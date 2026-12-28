'use strict';
/**
 * OpenVibe.Media: the private objects a task's images live in.
 *
 * A proof screenshot can show anything on the person's screen, so it never becomes a public file. The bytes go to
 * Media as a private object owned by the person, and the session shows a short-lived signed URL that only that
 * person (through Codes) can use. Media takes no app keys (C-71): Codes reaches its own tenant with its Network service
 * token (audience openvibe.media; media.object.upload and media.object.read, granted on the codes tenant only), the
 * person named in X-OV-Subject. Without a client secret there are no attachments, and the session simply shows the text.
 *
 *   createMedia({ config, fetchImpl })
 *     configured()                 is Media set up?
 *     put({ bytes, mime, name, kind, subject })   → { id }     a private object
 *     signed(id, subject)                         → { url }    a short-lived download URL
 *     uploadAttachments(list, subject)            → the list with the bytes swapped for object ids
 *     signAttachments(list, subject)              → the list with the object ids swapped for URLs
 *
 * Media allows each calling service 120 reads a minute, shared by every reader of Codes (Community #640, 12-16: a
 * proxy that asked for a new signed URL on every picture spent it after a restart, and a 429 became a missing
 * picture). So a signed URL is kept for the same person and object while at least half its life is left, two readers
 * asking at once share one call, and at most KEEP_MAX are kept. A 429, a 5xx, no answer within the time limit (headers
 * and body), an answer cut off, or a success that is not JSON is Media being busy, not a missing picture: no more
 * lookups until its Retry-After has passed, and the picture stays on its line marked `busy` with `retry_after` (no URL)
 * instead of being dropped. A 404 or 410 still drops it.
 *
 * One object Media is not ready with yet (a 409, 423 or 425: an upload not finished, still being checked) is not
 * missing either, and holds back no other picture: it alone waits its Retry-After. So does a 200 whose answer is no
 * usable signed URL (no URL, not https, with a user name, already expired) or is larger than one (META_MAX_BYTES).
 * Another refusal (400, 403, a 401 again with a new token) is left out: there is nothing to wait for.
 */
const { createServiceTokenClient } = require('openvibe-sdk/auth');

const DEFAULT_TTL = 900;      // a signed URL lives fifteen minutes
const MAX_BYTES = 12 * 1024 * 1024;
const SCOPE = 'media.object.upload media.object.read';
const KEEP_MAX = 5000;        // signed URLs kept at once
const BUSY_DEFAULT_S = 5;     // Media busy without a Retry-After
const BUSY_MAX_S = 60;
const META_MAX_BYTES = 64 * 1024;   // a download answer is a small JSON object; more than this is not one
const NOT_READY = new Set([409, 423, 425]);   // this object, not yet: ask again after its wait

/** Media's own wait, from its Retry-After header or problem body, 1 to 60 seconds. */
function retryAfterOf(res, json) {
    const fromHeader = Number(res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : NaN);
    const fromBody = Number(json && json.retry_after_seconds);
    const s = Number.isFinite(fromHeader) && fromHeader > 0 ? fromHeader : Number.isFinite(fromBody) && fromBody > 0 ? fromBody : BUSY_DEFAULT_S;
    return Math.min(BUSY_MAX_S, Math.max(1, Math.ceil(s)));
}

/** Not there yet, never missing. `gate` is Media itself busy (every lookup waits); without it, only this object. */
function busyError(retryAfter, message, gate = true) {
    const err = new Error(message || 'Media is busy');
    err.busy = true;
    err.gate = !!gate;
    err.retryAfter = Math.min(BUSY_MAX_S, Math.max(1, Math.ceil(Number(retryAfter) || BUSY_DEFAULT_S)));
    return err;
}

/** The answer's text, at most `max` bytes: null when it is larger (the rest is not read). */
async function readCapped(res, max) {
    const body = res && res.body;
    if (!body || typeof body.getReader !== 'function') {
        const text = String(await res.text());
        return Buffer.byteLength(text) > max ? null : text;
    }
    const reader = body.getReader();
    const parts = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > max) { reader.cancel().catch(() => {}); return null; }
        parts.push(Buffer.from(value));
    }
    return Buffer.concat(parts).toString('utf8');
}

function createMedia({ config, fetchImpl = globalThis.fetch, log = null, tokens = null, now = Date.now, timeoutMs = 30000 } = {}) {
    const media = (config && config.media) || {};
    const oauth = (config && config.oauth) || {};
    const url = String(media.url || '').replace(/\/+$/, '');
    const app = String(media.app || 'codes').trim() || 'codes';
    const ttl = Math.min(3600, Math.max(60, Number(media.ttl) || DEFAULT_TTL));
    // A signed URL is https, or http only when Media itself is (a development Media on this machine).
    const schemes = /^http:/i.test(url) ? ['https:', 'http:'] : ['https:'];
    const base = () => `${url}/api/v2/${encodeURIComponent(app)}/objects`;
    const auth = tokens || (oauth.clientSecret && config.networkInternalUrl
        ? createServiceTokenClient({ tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: oauth.clientId, clientSecret: oauth.clientSecret, audience: 'openvibe.media', scope: SCOPE, fetch: fetchImpl })
        : null);
    const configured = () => !!(url && auth);

    const warn = (msg) => { if (log && typeof log.warn === 'function') log.warn(msg); };

    async function call(method, apiUrl, subject, body, raw) {
        // Codes' own token for Media comes from Network first: Network not answering, a 429 or a 5xx there is busy too,
        // not a missing picture (and, like Media busy, holds back the next lookups instead of asking Network again).
        let authHeaders;
        try {
            authHeaders = await auth.authHeaders();
        } catch (e) {
            const status = Number(e && e.status) || 0;
            if (e && (e.retryable || status === 429 || status >= 500)) throw busyError(BUSY_DEFAULT_S, `Network gave no token for Media: ${String(e && e.message).slice(0, 120)}`);
            throw e;
        }
        const headers = { ...authHeaders, accept: 'application/json' };
        if (subject) headers['x-ov-subject'] = String(subject);
        if (body != null) headers['content-type'] = 'application/json';
        // The time limit covers the whole answer, its body too: a Media that sends its headers and then stalls is no
        // answer, and every reader sharing this lookup would wait on it.
        const ctrl = new AbortController();
        let timer;
        const late = new Promise((_, no) => { timer = setTimeout(() => { ctrl.abort(); no(new Error(`no answer within ${timeoutMs} ms`)); }, timeoutMs); });
        late.catch(() => {});
        let res;
        let text;
        try {
            res = await Promise.race([fetchImpl(apiUrl, { method, headers, body: body == null ? undefined : JSON.stringify(body), signal: ctrl.signal }), late]);
            if (res.status === 401 && auth.invalidate) auth.invalidate();
            text = await Promise.race([readCapped(res, META_MAX_BYTES), late]);
        } catch (e) {
            throw busyError(BUSY_DEFAULT_S, `Media did not answer: ${String(e && e.message).slice(0, 120)}`);
        } finally {
            clearTimeout(timer);
        }
        if (text === null) throw busyError(BUSY_DEFAULT_S, `Media answered HTTP ${res.status} with more than ${META_MAX_BYTES} bytes`);
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = null; }
        if (!res.ok) {
            const err = new Error(`Media answered HTTP ${res.status}`);
            err.status = res.status;
            err.body = json || text.slice(0, 200);
            if (res.status === 429 || res.status === 408 || res.status >= 500) { err.busy = true; err.gate = true; err.retryAfter = retryAfterOf(res, json); }
            else if (NOT_READY.has(res.status)) { err.busy = true; err.gate = false; err.retryAfter = retryAfterOf(res, json); }
            throw err;
        }
        // A success whose body is not JSON (a proxy's page, a cut answer) says nothing about the object: busy, not gone.
        if (raw && (json === null || typeof json !== 'object')) throw busyError(BUSY_DEFAULT_S, `Media answered HTTP ${res.status} with no readable answer`);
        return raw ? json : (json || {});
    }

    /** The bytes into a private object of the person: { id }. */
    async function put({ bytes, mime, name, kind = 'screenshot', subject } = {}) {
        if (!configured()) throw new Error('Media is not set up');
        const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes || ''), 'base64');
        if (!buf.length) throw new Error('no bytes');
        if (buf.length > MAX_BYTES) throw new Error('too big for Media');
        const init = await call('POST', base(), subject, {
            kind, visibility: 'private', mime_type: String(mime || 'image/png'),
            size_bytes: buf.length, filename: String(name || 'image'),
        });
        const up = init.upload || {};
        const res = await fetchImpl(up.url, { method: up.method || 'PUT', body: buf, headers: { 'content-type': String(mime || 'image/png') } });
        if (!res.ok) throw new Error(`Media refused the bytes: HTTP ${res.status}`);
        await call('POST', up.complete_url || `${base()}/${encodeURIComponent(init.id)}/complete`, subject, {});
        return { id: String(init.id || '') };
    }

    // Kept signed URLs, scoped to the person and the object: `${subject}\n${id}` → { url, expires_at, until }, oldest
    // first. A URL is handed out only while half its life is left, so a picture the page loads lazily still opens.
    const kept = new Map();
    const asking = new Map();   // the same key → the call in flight
    const waits = new Map();    // the same key → when this object alone may be asked again (not ready, no usable URL)
    let busyUntil = 0;

    /** A download answer Codes may hand out: a usable URL that has not expired, else null. */
    function usable(r) {
        if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.url !== 'string' || !r.url) return null;
        let u;
        try { u = new URL(r.url); } catch { return null; }
        if (!schemes.includes(u.protocol) || u.username || u.password) return null;
        if (r.expires_at != null) {
            const ends = Date.parse(r.expires_at);
            if (!Number.isFinite(ends) || ends <= now()) return null;
        }
        return { url: u.href, expires_at: r.expires_at == null ? null : String(r.expires_at) };
    }

    function keep(key, r) {
        const at = now();
        const ends = Math.min(Date.parse(r.expires_at) || at + ttl * 1000, at + ttl * 1000);
        const until = ends - (ends - at) / 2;
        if (!(until > at)) return;
        kept.delete(key);
        kept.set(key, { url: r.url, expires_at: r.expires_at || null, until });
        while (kept.size > KEEP_MAX) kept.delete(kept.keys().next().value);
    }

    /** A short-lived signed URL for a private object: { url, expires_at }. */
    async function signed(id, subject) {
        if (!configured()) return null;
        const key = `${subject || ''}\n${id}`;
        const hit = kept.get(key);
        if (hit && hit.until > now()) return { url: hit.url, expires_at: hit.expires_at };
        if (hit) kept.delete(key);
        if (asking.has(key)) return await asking.get(key);
        if (busyUntil > now()) throw busyError((busyUntil - now()) / 1000);
        const wait = waits.get(key);
        if (wait && wait > now()) throw busyError((wait - now()) / 1000, 'Media is not ready with this picture', false);
        if (wait) waits.delete(key);
        const ask = (async () => {
            try {
                const download = `${base()}/${encodeURIComponent(id)}/download?ttl=${ttl}`;
                let r;
                try {
                    r = await call('GET', download, subject, null, true);
                } catch (e) {
                    // A 401 is Codes' token, not the picture: call() dropped it, so ask once more with a new one.
                    if (!(e && e.status === 401 && auth.invalidate)) throw e;
                    r = await call('GET', download, subject, null, true);
                }
                const ok = usable(r);
                if (!ok) throw busyError(BUSY_DEFAULT_S, 'Media answered without a usable signed URL', false);
                keep(key, ok);
                return ok;
            } catch (e) {
                if (e && e.busy && e.gate !== false) busyUntil = Math.max(busyUntil, now() + e.retryAfter * 1000);
                else if (e && e.busy) {
                    waits.delete(key);
                    waits.set(key, now() + e.retryAfter * 1000);
                    while (waits.size > KEEP_MAX) waits.delete(waits.keys().next().value);
                }
                throw e;
            } finally {
                asking.delete(key);
            }
        })();
        asking.set(key, ask);
        return await ask;
    }

    /** A private object's bytes, for a page that must not hold its address (the Workbench's pictures). */
    async function bytes(id, subject) {
        const s = await signed(id, subject);
        if (!s || !s.url) throw Object.assign(new Error('that picture is gone'), { status: 404 });
        const res = await fetchImpl(s.url, { signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) throw Object.assign(new Error(`Media answered HTTP ${res.status}`), { status: res.status === 404 ? 404 : 503 });
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > MAX_BYTES) throw Object.assign(new Error('too big'), { status: 503 });
        return buf;
    }

    /** The object goes for good (the upload grant covers it). */
    async function remove(id, subject) { kept.delete(`${subject || ''}\n${id}`); await call('DELETE', `${base()}/${encodeURIComponent(id)}`, subject); return true; }

    /** A list of attachments whose bytes become private objects: the bytes are gone from the list. */
    async function uploadAttachments(list, subject) {
        const arr = Array.isArray(list) ? list : [];
        if (!arr.length || !configured()) return arr;
        const out = [];
        for (const a of arr) {
            if (!a || typeof a !== 'object') continue;
            const data = a.data ? String(a.data) : '';
            if (!data) { out.push(a); continue; }
            try {
                const put_ = await put({ bytes: data, mime: a.mime, name: a.name, kind: a.kind === 'image' ? 'screenshot' : 'file', subject });
                out.push({ url: '', media: put_.id, name: a.name || '', mime: a.mime || '', kind: a.kind || '', role: a.role || 'output' });
            } catch (e) {
                warn(`[Codes] a picture did not reach Media: ${String(e && e.message).slice(0, 160)}`);
            }
        }
        return out;
    }

    /**
     * A list of attachments whose objects become signed URLs: { url, … }. A status a stored line carried is never
     * passed on: only this answer marks a picture busy.
     */
    async function signAttachments(list, subject) {
        const arr = Array.isArray(list) ? list : [];
        if (!arr.length || !configured()) return arr;
        const out = [];
        for (const a of arr) {
            if (!a || typeof a !== 'object') continue;
            if (!a.media || a.url) { out.push(a); continue; }
            const { busy: _busy, retry_after: _retry, ...rest } = a;
            try {
                const s = await signed(a.media, subject);
                if (s && s.url) out.push({ ...rest, url: s.url });
            } catch (e) {
                // Busy is not missing: the picture stays, with no URL yet and when to ask again.
                if (e && e.busy) { out.push({ ...rest, url: '', busy: true, retry_after: e.retryAfter }); continue; }
                warn(`[Codes] a picture could not be signed: ${String(e && e.message).slice(0, 160)}`);
            }
        }
        return out;
    }

    return { configured, put, signed, bytes, remove, uploadAttachments, signAttachments, apiBase: base };
}

module.exports = { createMedia, DEFAULT_TTL, MAX_BYTES, KEEP_MAX, META_MAX_BYTES };
