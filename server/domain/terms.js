'use strict';
/**
 * The network's term registry for the Codes MCP server (plan-link-graph-1218, piece 6): an agent writes a post and
 * asks which of our terms it names, so the post links to the OpenVibe page for each one — Connect, the Link
 * installer, WHIP, a site, a tool, a concept with a Wiki article.
 *
 * The registry comes from OpenVibe.Network (GET /api/v1/terms, public and versioned) and is matched with
 * openvibe-shared/ov-terms, the one linker every site runs. It is compiled once per registry version and kept for
 * ten minutes. A registry that cannot be read leaves the text exactly as it was: a post is never lost to a link.
 *
 * Bounds (plan 197): the registry is another service's reply, so it is bounded before it is parsed or walked. A body
 * over MAX_BODY_BYTES is refused (a declared length unread, a stream cancelled at the limit), and only the first
 * MAX_TERMS terms are looked at (the registry lists its curated terms first). These are the limits of openvibe-shared's
 * terms linker and OpenVibe.Live's glossary; ov-terms' compile() then bounds each term's aliases and fields. One
 * read is in flight per registry at a time: callers that arrive while it runs wait for that read, not a second one.
 */
const OVTerms = require('openvibe-shared/ov-terms');
const { catalog } = require('openvibe-shared/crawlable');

const DEFAULT_NETWORK = 'https://openvibe.network';
const TTL_MS = 10 * 60_000;        // a compiled matcher is good for ten minutes
const RETRY_MS = 30_000;           // a registry that failed is not asked again straight away
const DENSITY = 60;                // one link per ~60 words: the spacing the shared linker keeps
const MAX_LINKS = 40;              // and never more than forty links in one text
const MAX_TEXT = 50_000;           // and never more than fifty thousand characters in one text
const MAX_BODY_BYTES = 2 * 1024 * 1024; // a registry reply larger than this is refused before it is parsed
const MAX_TERMS = 10_000;          // and only its first ten thousand terms are looked at
const compiled = new Map();        // registry url -> { matcher, version, at, failedAt }
const inflight = new Map();        // registry url -> the read that is running now

/** Where the registry lives. OPENVIBE_NETWORK_URL points the tool at another network (a test, a staging one). */
function registryUrl(env) {
    const e = env || process.env;
    const base = String(e.OPENVIBE_NETWORK_URL || e.OV_NETWORK_URL || DEFAULT_NETWORK).replace(/\/+$/, '');
    return base + '/api/v1/terms';
}

/**
 * Our own pages: the hosts of the shared site list, and the network the registry came from when that network is
 * itself https. A term that points anywhere else is not ours, and an outside link stays what the author wrote
 * (plan-link-graph-1218: "only our pages as targets").
 */
function ourHosts(registry) {
    const hosts = new Set();
    for (const site of (catalog && catalog.sites) || []) {
        try { hosts.add(new URL(site.url).host.toLowerCase()); } catch { /* not a url */ }
    }
    try {
        const u = new URL(registry);
        if (u.protocol === 'https:') hosts.add(u.host.toLowerCase());
    } catch { /* no registry host */ }
    return hosts;
}

/** Whether a term's page is one of ours. */
function isOurs(url, hosts) {
    let u;
    try { u = new URL(String(url || '')); } catch { return false; }
    if (u.protocol !== 'https:') return false;
    const host = u.host.toLowerCase();
    for (const h of hosts) if (host === h || host.endsWith('.' + h)) return true;
    return false;
}

/**
 * The matcher for the registry's current version, or null when the registry cannot be read at all. A registry that
 * has expired and cannot be refreshed is not used: its terms may have changed, and a link to a page that is gone
 * is worse than no link.
 */
async function matcher(url, options) {
    const opts = options || {};
    const now = opts.now || (() => Date.now());
    const at = now();
    const hit = compiled.get(url);
    if (hit && hit.matcher && at - hit.at < TTL_MS) return hit.matcher;
    if (hit && hit.failedAt && at - hit.failedAt < RETRY_MS) return null;
    // A cold or expired registry is read once, however many callers ask for it at the same time.
    const running = inflight.get(url);
    if (running) return running;
    const read = refresh(url, opts, now).finally(() => inflight.delete(url));
    inflight.set(url, read);
    return read;
}

async function refresh(url, opts, now) {
    const fetchFn = opts.fetchImpl || globalThis.fetch;
    const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : MAX_BODY_BYTES;
    try {
        const res = await fetchFn(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
        if (!res || !res.ok) { await cancelBody(res); throw new Error('the term registry answered ' + (res ? res.status : 'nothing')); }
        const doc = JSON.parse(await readBounded(res, maxBytes));
        if (!doc || !Array.isArray(doc.terms)) throw new Error('the term registry answered no terms');
        const version = doc.version == null ? '' : String(doc.version).slice(0, 200);
        const hosts = ourHosts(url);
        const terms = doc.terms.slice(0, MAX_TERMS).filter((t) => isOurs(t && t.url, hosts));
        const m = OVTerms.compile(terms, { version });
        compiled.set(url, { matcher: m, version, at: now(), failedAt: 0 });
        return m;
    } catch (err) {
        // The registry could not be read: no links at all, and the next read waits a moment before it tries again.
        compiled.set(url, { matcher: null, version: '', at: 0, failedAt: now() });
        return null;
    }
}

async function cancelBody(res) {
    try { if (res && res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch { /* already closed */ }
}

/**
 * The reply's text, never more than maxBytes of it: a declared Content-Length over the limit is refused unread, and
 * the stream is read chunk by chunk and cancelled at the limit. A reply with no stream to read is refused rather
 * than read whole.
 */
async function readBounded(res, maxBytes) {
    const tooLarge = () => new Error('the term registry answered more than ' + maxBytes + ' bytes');
    const declared = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : NaN);
    if (Number.isFinite(declared) && declared > maxBytes) { await cancelBody(res); throw tooLarge(); }
    if (!res.body || typeof res.body.getReader !== 'function') throw new Error('the term registry reply has no body to read');
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
            try { await reader.cancel(); } catch { /* already closed */ }
            throw tooLarge();
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    // Decoded the way fetch's res.json() decodes: UTF-8 with a leading byte order mark dropped, so a registry that
    // writes one is read as it was before the reply was bounded.
    return new TextDecoder('utf-8').decode(Buffer.concat(chunks, total));
}

/** The text with our terms linked, and the terms it names. */
async function linkTerms(args, options) {
    const opts = options || {};
    const a = args || {};
    const src = String(a.text == null ? '' : a.text);
    const format = a.format == null ? 'markdown' : (a.format === 'html' ? 'html' : (a.format === 'markdown' ? 'markdown' : null));
    if (!format) return { ok: false, format: String(a.format), text: src, mentions: [], note: 'the format must be "markdown" or "html"' };
    // A text is bounded before it is walked: the linker reads every line and every segment of it, so a caller
    // that hands in a huge one would make the server do that much work for it. A post that is too big is left
    // alone, the way a post is never lost to a link.
    if (src.length > MAX_TEXT) return { ok: false, format, text: src, mentions: [], note: 'the text is longer than ' + MAX_TEXT + ' characters; the text is unchanged' };
    const m = await matcher(opts.url || registryUrl(), opts);
    if (!m) return { ok: false, format, text: src, mentions: [], note: 'the term registry could not be read; the text is unchanged' };
    try {
        if (format === 'html') {
            const out = OVTerms.linkHtml(src, { matcher: m, self: a.self || null });
            return { ok: true, format, text: out.html, mentions: mentionList(out.mentions) };
        }
        const out = linkMarkdown(src, m, a.self || null);
        return { ok: true, format, text: out.text, mentions: mentionList(out.mentions) };
    } catch (err) {
        return { ok: false, format, text: src, mentions: [], note: 'the linker failed; the text is unchanged' };
    }
}

function mentionList(terms) {
    return (terms || []).map((t) => ({ id: t.id, label: t.label, url: t.url }));
}

/** The parts of a markdown line that are never linked: inline code, a link, an image, a reference, a bare URL. */
const PROTECTED = /(`[^`]*`|\[[^\]]*\]\([^)]*\)|\[[^\]]*\](?:\[[^\]]*\])?|<https?:\/\/[^>]*>|https?:\/\/[^\s)]+)/g;

/** Whether a term is the page's own subject: a page never links to itself. */
function isSelfTerm(term, self) {
    if (!self) return false;
    const list = Array.isArray(self) ? self : [self];
    return list.some((x) => x && (x === term.id || x === term.url || String(term.url).replace(/\/$/, '') === String(x).replace(/\/$/, '')));
}

/**
 * What every markdown line is: text, a heading, a quote or code. The shared linker leaves a heading, a quote and a
 * code block alone, and so does this one (plan-link-graph-1218: "never inside headings, code, existing links,
 * buttons, or quotes"). A quote that continues on the next line is still a quote, and an indented code block is
 * code as well as a fenced one.
 */
function blockKinds(lines) {
    const kinds = new Array(lines.length).fill('text');
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        if (/^\s{0,3}(```|~~~)/.test(line)) {
            const fence = line.trim()[0];
            kinds[i] = 'code';
            i++;
            while (i < lines.length) {
                kinds[i] = 'code';
                const closes = /^\s{0,3}(```|~~~)/.test(lines[i]);
                i++;
                if (closes && lines[i - 1].trim()[0] === fence) break;
            }
            continue;
        }
        if (/^\s{0,3}#{1,6}(\s|$)/.test(line)) { kinds[i] = 'heading'; i++; continue; }
        if (/^\s{0,3}>/.test(line)) {
            kinds[i] = 'quote';
            i++;
            // The quote goes on: every line that starts with ">", and the lines that continue it without one.
            while (i < lines.length) {
                const l = lines[i];
                if (/^\s*$/.test(l)) break;
                if (/^\s{0,3}>/.test(l)) { kinds[i] = 'quote'; i++; continue; }
                if (/^\s{0,3}(#{1,6}(\s|$)|```|~~~)/.test(l)) break;
                if (/^( {4}|\t)/.test(l)) break;
                kinds[i] = 'quote';
                i++;
            }
            continue;
        }
        if (/^( {4}|\t)/.test(line)) {
            kinds[i] = 'code';
            i++;
            while (i < lines.length && (/^( {4}|\t)/.test(lines[i]) || /^\s*$/.test(lines[i]))) {
                if (/^\s*$/.test(lines[i])) {
                    // A blank line does not end the block when the next line is indented again.
                    let j = i;
                    while (j < lines.length && /^\s*$/.test(lines[j])) j++;
                    if (j < lines.length && /^( {4}|\t)/.test(lines[j])) {
                        for (; i < j; i++) kinds[i] = 'code';
                        continue;
                    }
                    break;
                }
                kinds[i] = 'code';
                i++;
            }
            continue;
        }
        // A setext heading: a line under "===" or "---".
        if (i + 1 < lines.length && /^\s{0,3}(=+|-+)\s*$/.test(lines[i + 1]) && !/^\s*$/.test(line)) {
            kinds[i] = 'heading';
            kinds[i + 1] = 'heading';
            i += 2;
            continue;
        }
        i++;
    }
    return kinds;
}

/**
 * Markdown with the shared linker's rules: a heading, a quote, a code block and an existing link stay as they
 * were; a term is linked once in a section; two links keep ~60 words between them; the page never links to
 * itself; and a term in a later section is linked again.
 */
function linkMarkdown(src, m, self) {
    const lines = src.split('\n');
    const kinds = blockKinds(lines);
    const mentions = [];
    const named = new Set();
    let linked = new Set();         // the terms linked in this section
    let words = 0;                  // the words before this line
    let lastLinkAt = -Infinity;     // where the last link was
    let count = 0;                  // the links so far
    const out = lines.map((line, i) => {
        // The shared linker counts the words of every block, even the ones it does not link (a heading, a quote,
        // a code block), so two links keep the same distance apart in both paths.
        const wordStarts = Array.from(line.matchAll(/\S+/g), (w) => w.index);
        let word = 0;
        let buf = '';
        const kind = kinds[i];
        if (kind === 'heading') {
            if (/^\s{0,3}##(\s|$)/.test(line)) linked = new Set();   // a new section
        } else if (kind === 'text') {
            for (const part of segments(line)) {
                if (!part.free) { buf += part.text; continue; }
                let cursor = 0;
                for (const h of OVTerms.find(part.text, m)) {
                    if (linked.has(h.term.id) || isSelfTerm(h.term, self)) continue;
                    const at = part.at + h.start;
                    while (word < wordStarts.length && wordStarts[word] < at) word++;
                    if (words + word - lastLinkAt < DENSITY) continue;
                    if (count >= MAX_LINKS) break;
                    buf += part.text.slice(cursor, h.start) + '[' + part.text.slice(h.start, h.end) + '](' + h.term.url + ')';
                    cursor = h.end;
                    linked.add(h.term.id);
                    if (!named.has(h.term.id)) { named.add(h.term.id); mentions.push(h.term); }
                    lastLinkAt = words + word;
                    count++;
                }
                buf += part.text.slice(cursor);
            }
        }
        words += wordStarts.length;
        return kind === 'text' ? buf : line;
    });
    return { text: out.join('\n'), mentions };
}

/** A line as the parts that may be linked and the parts that may not. */
function segments(line) {
    const parts = [];
    let last = 0;
    PROTECTED.lastIndex = 0;
    let hit = PROTECTED.exec(line);
    while (hit) {
        if (hit.index > last) parts.push({ text: line.slice(last, hit.index), at: last, free: true });
        parts.push({ text: hit[0], at: hit.index, free: false });
        last = hit.index + hit[0].length;
        hit = PROTECTED.exec(line);
    }
    if (last < line.length) parts.push({ text: line.slice(last), at: last, free: true });
    return parts;
}

module.exports = { linkTerms, matcher, registryUrl, linkMarkdown, isOurs, ourHosts, MAX_TEXT, MAX_BODY_BYTES, MAX_TERMS };
