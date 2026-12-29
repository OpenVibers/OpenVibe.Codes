'use strict';
/**
 * The Workbench's guess at where a mark comes from: the files of our repository (and of openvibe-shared, which draws much
 * of every page) that name what the mark is on. No AI: OpenVibe Git, beside us on the same server, searches the default
 * branch (server/domain/forge.js, searchCode): no key, nobody's own rights, never a clone, and nothing leaves the server.
 *
 *   createWorkbenchFiles({ git, now, log })
 *     keyOf(note, repository)   → what the guess depends on, hashed; null when there is nothing to search (not our site)
 *     find(note, repository)    → { at, by, repository, files: [{ repository, file, line, why, url }], problem? , later? }
 *     by                        'git': who made a guess; one kept by an earlier finder (GitHub's, #943) is made again
 *
 * What is searched for are names of the page's code (ids, classes, data attributes), and only plain ones (letters, digits,
 * - and _). The words a mark shows are never sent anywhere: they may be somebody's name or message. They only help here,
 * between the lines the names led to. `why` says what matched as a quoted, shortened value: it is page text, shown as such.
 */
const crypto = require('crypto');

const SHARED = 'OpenVibers/OpenVibe.Shared', BY = 'git';
const NAME = /^-?[A-Za-z_][A-Za-z0-9_-]{2,59}$/, DATA = /^data-[a-z0-9][a-z0-9-]{0,50}$/;
const MADE_UP = /\d{4,}|[0-9a-f]{8,}|^(css|sc|jsx|svelte)-/i;
// Names so common that a search for them says nothing.
const PLAIN = new Set('active,btn,button,card,container,content,hidden,icon,item,link,list,main,muted,row,sr-only,tab,tabs,text,title,wrapper,header,footer,nav,page,body,label,small,input,form,grid,flex,col'.split(','));
const WEIGHT = { id: 10, class: 8, data: 7, rule: 5, word: 2, near: 1.5 };
const MAX = { terms: 6, words: 4, files: 5, perMinute: 60, cacheMs: 15 * 60000 };
const quoted = (v) => `"${String(v).slice(0, 40)}${String(v).length > 40 ? '…' : ''}"`;

/** The ids, classes and data attributes a selector names: the last part is the element, the rest is around it. */
function namesIn(selector, own, near) {
    const parts = String(selector || '').replace(/:nth-of-type\(\d+\)/g, '').split(/\s*(?:>>>|>|\+|~|\s)\s*/).filter(Boolean);
    parts.forEach((part, i) => {
        const into = i === parts.length - 1 ? own : near;
        for (const m of part.matchAll(/([#.])((?:\\.|[A-Za-z0-9_-])+)/g)) into.push([m[1] === '#' ? 'id' : 'class', m[2].replace(/\\(.)/g, '$1')]);
        for (const m of part.matchAll(/\[(data-[a-z0-9-]+)/gi)) into.push(['data', m[1].toLowerCase()]);
    });
}

/** What a mark is known by, strongest first: [{ kind, term, weight }]; its words (kind 'word') come last and are never searched for outside. */
function cluesOf(note) {
    const seen = new Map();
    const add = (kind, term) => {
        const t = String(term || '');
        const ok = kind === 'data' ? DATA.test(t) : kind === 'word' ? /^\p{L}{6,30}$/u.test(t) : NAME.test(t) && !MADE_UP.test(t) && !PLAIN.has(t.toLowerCase());
        const k = kind === 'word' ? t.toLowerCase() : t;
        if (ok && (!seen.has(k) || seen.get(k).weight < WEIGHT[kind])) seen.set(k, { kind, term: kind === 'word' ? k : t, weight: WEIGHT[kind] });
    };
    for (const m of (note && Array.isArray(note.marks) ? note.marks : [])) {
        const on = m && m.on && typeof m.on === 'object' ? m.on : null;
        if (!on) continue;
        const own = [], near = [], rules = [];
        namesIn(on.selector, own, near);
        if (on.name && on.name !== 'the page') namesIn(on.name, own, []);
        for (const r of Array.isArray(on.rules) ? on.rules.slice(0, 8) : []) namesIn(r && r.selector, rules, []);
        // What a later build of the Companion sends by name (OpenVibe.Extensions, workbench/page/describe.js).
        if (on.id) own.push(['id', on.id]);
        for (const c of Array.isArray(on.classes) ? on.classes.slice(0, 8) : []) own.push(['class', c]);
        for (const d of Array.isArray(on.data) ? on.data.slice(0, 8) : []) own.push(['data', String(d).split('=')[0].toLowerCase()]);
        for (const [k, t] of own) add(k, t);
        for (const [k, t] of rules) add(k === 'class' ? 'rule' : k, t);
        for (const [k, t] of near) add(k === 'data' ? 'data' : 'near', t);
        const words = String(on.text || '').replace(/\[covered:[^\]]*\]/g, ' ').split(/[^\p{L}]+/u).filter((w) => w.length >= 6 && w.length <= 30);
        for (const w of [...new Set(words)].sort((a, b) => b.length - a.length).slice(0, 2)) add('word', w);
    }
    const all = [...seen.values()].sort((a, b) => b.weight - a.weight || b.term.length - a.term.length);
    return [...all.filter((c) => c.kind !== 'word').slice(0, MAX.terms), ...all.filter((c) => c.kind === 'word').slice(0, MAX.words)];
}

/** How much a file is the one that draws a thing: a template or component more than a stylesheet, a test or a log least. */
function kindOf(path) {
    const p = String(path);
    if (/(^|\/)(tests?|__tests__|spec|e2e|fixtures?)\//i.test(p) || /\.(test|spec)\.[a-z]+$/i.test(p)) return 0.25;
    if (/(^|\/)(dist|build|vendor|node_modules|coverage)\//i.test(p) || /\.min\.[a-z]+$|\.map$|(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock)$/i.test(p)) return 0.2;
    if (/(^|\/)(CHANGELOG|CHANGES|HISTORY|RELEASES?)(\.[a-z]+)?$/i.test(p) || /\.md$/i.test(p) || /(^|\/)docs\//i.test(p)) return 0.2;
    if (/(^|\/)(showcase|gallery|demos?|examples?)([./-]|$)/i.test(p)) return 0.4;   // it shows the thing, the part itself draws it
    if (/\.(html?|ejs|hbs|njk|pug|vue|svelte|jsx|tsx|astro)$/i.test(p)) return 1.3;
    if (/\.[cm]?[jt]s$/i.test(p) && /(^|\/)(views?|templates?|components?|render|pages|partials)\//i.test(p)) return 1.3;
    if (/\.[cm]?[jt]s$/i.test(p) && /(^|\/)public\//i.test(p)) return 1.1;
    if (/\.(css|scss|sass|less)$/i.test(p)) return 0.7;   // it shapes the thing, and names whatever is around it too
    return 0.8;
}
const rarity = (n) => (n <= 3 ? 1 : n <= 10 ? 0.6 : n <= 30 ? 0.3 : 0);

/** Does a line name the term as a whole name? Git finds "ov-row" in "ov-row-tile" too. */
// A term is only letters, digits, - and _ (cluesOf): nothing in it means anything to a pattern.
const wholeOf = (clue) => new RegExp(`(^|[^A-Za-z0-9_-])${clue.term}($|[^A-Za-z0-9_-])`, clue.kind === 'word' ? 'iu' : 'u');
/** → { line, markup }: of a file's lines that name the term, the first that writes it into markup (class=, id=), else the first. */
function lineOf(lines, clue) {
    const markup = clue.kind === 'id' ? /\bid=|getElementById|\bid:/ : clue.kind === 'data' ? /\bdata-[a-z0-9-]+=|dataset/ : /\bclass=|className|classList/;
    const drawn = lines.find((l) => markup.test(l.text));
    return { line: (drawn || lines[0]).line, markup: !!drawn };
}

function createWorkbenchFiles({ git, now = Date.now, log = console }) {
    const cache = new Map(), spent = [];
    const reposFor = (repository) => [...new Set([repository, SHARED])];
    const linkOf = (repository, file, line) => `${git.publicUrl}/${repository.toLowerCase()}/blob?path=${encodeURIComponent(file)}${line ? `#L${line}` : ''}`;

    function keyOf(note, repository) {
        const clues = repository ? cluesOf(note) : [];
        return clues.some((c) => c.kind !== 'word') ? crypto.createHash('sha256').update(JSON.stringify([repository, clues])).digest('hex').slice(0, 32) : null;
    }

    /** One search of one repository, from the cache when it was asked lately; so many a minute that Git has time for people. */
    async function search(repository, term) {
        const key = `${repository}|${term}`, hit = cache.get(key);
        if (hit && now() - hit.at < MAX.cacheMs) return hit.value;
        while (spent.length && now() - spent[0] > 60000) spent.shift();
        if (spent.length >= MAX.perMinute) throw Object.assign(new Error('busy'), { later: true });
        spent.push(now());
        const value = await git.searchCode(repository, term);
        cache.set(key, { at: now(), value });
        if (cache.size > 500) cache.delete(cache.keys().next().value);
        return value;
    }

    async function find(note, repository) {
        const all = repository ? cluesOf(note) : [], files = new Map(), absent = new Set();
        const clues = all.filter((c) => c.kind !== 'word'), words = all.filter((c) => c.kind === 'word');
        const out = { at: new Date(now()).toISOString(), by: BY, repository, files: [] };
        if (!clues.length) return out;
        if (!git || typeof git.searchCode !== 'function') return { ...out, problem: 'Codes cannot search our repositories here' };
        search: for (const clue of clues) {
            const named = wholeOf(clue), found = [];
            let cut = false;
            for (const repo of reposFor(repository)) {
                if (absent.has(repo)) continue;
                try {
                    const r = await search(repo, clue.term), by = new Map();
                    cut = cut || r.cut;
                    for (const l of r.lines) if (named.test(l.text)) { if (!by.has(l.path)) by.set(l.path, []); by.get(l.path).push(l); }
                    for (const [path, lines] of by) found.push({ repo, path, lines });
                } catch (e) {
                    if (e && e.later) { out.later = true; break search; }
                    if (e && e.status === 404) { absent.add(repo); continue; }
                    out.problem = 'OpenVibe Git did not answer the search';
                    log.warn(`[workbench] a search for a mark's file failed: ${String(e && e.message).slice(0, 120)}`);
                    break search;
                }
            }
            const worth = clue.weight * Math.min(rarity(found.length), cut ? 0.3 : 1);
            if (!worth) continue;
            for (const { repo, path, lines } of found) {
                const k = `${repo} ${path}`, f = files.get(k) || { repository: repo, file: path, score: 0, clues: [], seen: [], ...lineOf(lines, clue) };
                f.score += worth * kindOf(path);
                f.clues.push(clue);
                f.seen.push(...lines);
                files.set(k, f);
            }
        }
        if (absent.has(repository) && !files.size && !out.problem) out.problem = 'OpenVibe Git does not have this repository';
        // A file that writes the name into markup draws the thing, a stylesheet only shapes it; the mark's words, on the same lines, decide between likes.
        for (const f of files.values()) {
            if (f.markup) f.score *= 1.5;
            const said = words.filter((w) => f.seen.some((l) => wholeOf(w).test(l.text)));
            f.score += said.length * WEIGHT.word * kindOf(f.file);
            f.clues.push(...said);
        }
        const order = [...files.values()].sort((a, b) => b.score - a.score || (b.repository === repository) - (a.repository === repository) || a.file.localeCompare(b.file));
        for (const f of order.slice(0, MAX.files)) {
            const why = f.clues.slice(0, 3).map((c) => `${c.kind === 'rule' || c.kind === 'near' ? 'class' : c.kind === 'data' ? 'data attribute' : c.kind} ${quoted(c.term)}${c.kind === 'near' ? ' around it' : ''}`).join(', ');
            out.files.push({ repository: f.repository, file: f.file.slice(0, 300), line: f.line, why, url: linkOf(f.repository, f.file, f.line) });
        }
        return out;
    }

    return { keyOf, find, by: BY };
}

module.exports = { createWorkbenchFiles, cluesOf, kindOf, lineOf, SHARED };
