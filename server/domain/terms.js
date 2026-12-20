'use strict';
/**
 * The network's term registry for the Codes MCP server (plan-link-graph-1218, piece 6): an agent writes a post and
 * asks which of our terms it names, so the post links to the OpenVibe page for each one — Connect, the Link
 * installer, WHIP, a site, a tool, a concept with a Wiki article.
 *
 * The registry comes from OpenVibe.Network (GET /api/v1/terms, public and versioned) and is matched with
 * openvibe-shared/ov-terms, the one linker every site runs. It is compiled once per registry version and kept for
 * ten minutes. A registry that cannot be read leaves the text exactly as it was: a post is never lost to a link.
 */
const OVTerms = require('openvibe-shared/ov-terms');

const DEFAULT_NETWORK = 'https://openvibe.network';
const TTL_MS = 10 * 60_000;        // a compiled matcher is good for ten minutes
const RETRY_MS = 30_000;           // a registry that failed is not asked again straight away
const compiled = new Map();        // registry url -> { matcher, version, at, failedAt }

/** Where the registry lives. OPENVIBE_NETWORK_URL points the tool at another network (a test, a staging one). */
function registryUrl(env) {
    const e = env || process.env;
    const base = String(e.OPENVIBE_NETWORK_URL || e.OV_NETWORK_URL || DEFAULT_NETWORK).replace(/\/+$/, '');
    return base + '/api/v1/terms';
}

/** The matcher for the registry's current version, or null when the registry cannot be read at all. */
async function matcher(url, options) {
    const opts = options || {};
    const fetchFn = opts.fetchImpl || globalThis.fetch;
    const now = opts.now || (() => Date.now());
    const at = now();
    const hit = compiled.get(url);
    if (hit && hit.matcher && at - hit.at < TTL_MS) return hit.matcher;
    if (hit && hit.failedAt && at - hit.failedAt < RETRY_MS) return hit.matcher || null;
    try {
        const res = await fetchFn(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
        if (!res || !res.ok) throw new Error('the term registry answered ' + (res ? res.status : 'nothing'));
        const doc = await res.json();
        if (!doc || !Array.isArray(doc.terms)) throw new Error('the term registry answered no terms');
        const version = doc.version == null ? '' : String(doc.version);
        const m = OVTerms.compile(doc.terms, { version });
        compiled.set(url, { matcher: m, version, at: now(), failedAt: 0 });
        return m;
    } catch (err) {
        // The last good matcher stays in use; the next read waits a moment before it tries again.
        compiled.set(url, { matcher: hit ? hit.matcher : null, version: hit ? hit.version : '', at: hit ? hit.at : 0, failedAt: now() });
        return hit ? hit.matcher : null;
    }
}

/** The text with our terms linked, and the terms it names. */
async function linkTerms(args, options) {
    const opts = options || {};
    const a = args || {};
    const src = String(a.text == null ? '' : a.text);
    const format = a.format === 'html' ? 'html' : 'markdown';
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

/**
 * Markdown: each term is linked once in the text. A quote (a line that starts with ">") and a fenced code block
 * stay verbatim, the way the shared linker leaves a blockquote and a code element alone.
 */
function linkMarkdown(src, m, self) {
    const linked = new Set();
    const mentions = [];
    let inCode = false;
    const out = src.split('\n').map((line) => {
        if (/^\s*```/.test(line)) { inCode = !inCode; return line; }
        if (inCode || /^\s*>/.test(line)) return line;
        let buf = '';
        for (const part of OVTerms.linkText(line, { matcher: m, self })) {
            if (!part.term || linked.has(part.term.id)) { buf += part.text; continue; }
            linked.add(part.term.id);
            mentions.push(part.term);
            buf += '[' + part.text + '](' + part.term.url + ')';
        }
        return buf;
    });
    return { text: out.join('\n'), mentions };
}

module.exports = { linkTerms, matcher, registryUrl, linkMarkdown };