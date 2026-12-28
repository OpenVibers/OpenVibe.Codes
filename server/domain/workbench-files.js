'use strict';
/**
 * The Workbench's guess at where a mark comes from: the files of our repository (and of openvibe-shared, which draws much
 * of every page) that name what the mark is on. No AI: GitHub's code search at the default branch, with Codes' own token
 * (server/domain/github.js), never a person's and never a clone.
 *
 *   createWorkbenchFiles({ github, now, log })
 *     keyOf(note, repository)   → what the guess depends on, hashed; null when there is nothing to search (not our site)
 *     find(note, repository)    → { at, repository, files: [{ repository, file, line, why, url }], problem? , later? }
 *
 * What is searched for are names of the page's code (ids, classes, data attributes), and only plain ones (letters, digits,
 * - and _): no quote, colon or slash can reach the query and name another repository. The words a mark shows never leave
 * Codes: they may be somebody's name or message. They are only looked for here, in the files the names led to. `why` says
 * what matched as a quoted, shortened value: it is page text, shown as such.
 */
const crypto = require('crypto');

const SHARED = 'OpenVibers/OpenVibe.Shared';
const NAME = /^-?[A-Za-z_][A-Za-z0-9_-]{2,59}$/, DATA = /^data-[a-z0-9][a-z0-9-]{0,50}$/;
const MADE_UP = /\d{4,}|[0-9a-f]{8,}|^(css|sc|jsx|svelte)-/i;
// Names so common that a search for them says nothing: left out before spending GitHub's budget on them.
const PLAIN = new Set('active,btn,button,card,container,content,hidden,icon,item,link,list,main,muted,row,sr-only,tab,tabs,text,title,wrapper,header,footer,nav,page,body,label,small,input,form,grid,flex,col'.split(','));
const WEIGHT = { id: 10, class: 8, data: 7, rule: 5, word: 2, near: 1.5 };
const MAX = { terms: 6, words: 4, files: 5, perMinute: 9, cacheMs: 15 * 60000 };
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
    if (/\.(html?|ejs|hbs|njk|pug|vue|svelte|jsx|tsx|astro)$/i.test(p)) return 1.3;
    if (/\.[cm]?[jt]s$/i.test(p) && /(^|\/)(views?|templates?|components?|render|pages|partials)\//i.test(p)) return 1.3;
    if (/\.[cm]?[jt]s$/i.test(p) && /(^|\/)public\//i.test(p)) return 1.1;
    if (/\.(css|scss|sass|less)$/i.test(p)) return 0.7;   // it shapes the thing, and names whatever is around it too
    return 0.8;
}
const rarity = (n) => (n <= 3 ? 1 : n <= 10 ? 0.6 : n <= 30 ? 0.3 : 0);

/** → { line, markup }: the first line that names the term as a whole name, one that writes it into markup (class=, id=) before any other. */
function lineOf(text, clue) {
    // A term is only letters, digits, - and _ (cluesOf): nothing in it means anything to a pattern.
    const whole = new RegExp(`(^|[^A-Za-z0-9_-])${clue.term}($|[^A-Za-z0-9_-])`, clue.kind === 'word' ? 'iu' : 'u');
    const lines = String(text).split('\n');
    const markup = clue.kind === 'id' ? /\bid=|getElementById|\bid:/ : clue.kind === 'data' ? /\bdata-[a-z0-9-]+=|dataset/ : /\bclass=|className|classList/;
    let first = 0;
    for (let i = 0; i < lines.length; i++) {
        if (!whole.test(lines[i])) continue;
        if (clue.kind !== 'word' && markup.test(lines[i])) return { line: i + 1, markup: true };
        if (!first) first = i + 1;
    }
    return { line: first || null, markup: false };
}

function createWorkbenchFiles({ github, now = Date.now, log = console }) {
    const cache = new Map(), spent = [];
    const reposFor = (repository) => [...new Set([repository, SHARED])];

    function keyOf(note, repository) {
        const clues = repository ? cluesOf(note) : [];
        return clues.some((c) => c.kind !== 'word') ? crypto.createHash('sha256').update(JSON.stringify([repository, clues])).digest('hex').slice(0, 32) : null;
    }

    /** One search, from the cache when it was asked lately; GitHub allows ten a minute, so this spends at most nine. */
    async function search(term, repos) {
        const key = `${repos.join(' ')}|${term}`, hit = cache.get(key);
        if (hit && now() - hit.at < MAX.cacheMs) return hit.value;
        while (spent.length && now() - spent[0] > 60000) spent.shift();
        if (spent.length >= MAX.perMinute) throw Object.assign(new Error('busy'), { later: true });
        spent.push(now());
        const value = await github.searchCode(term, repos);
        cache.set(key, { at: now(), value });
        if (cache.size > 500) cache.delete(cache.keys().next().value);
        return value;
    }

    async function find(note, repository) {
        const all = repository ? cluesOf(note) : [], repos = reposFor(repository), files = new Map();
        const clues = all.filter((c) => c.kind !== 'word'), words = all.filter((c) => c.kind === 'word');
        const out = { at: new Date(now()).toISOString(), repository, files: [] };
        if (!clues.length) return out;
        if (!github || typeof github.searchCode !== 'function') return { ...out, problem: 'Codes cannot search our repositories here' };
        for (const clue of clues) {
            let r;
            try { r = await search(clue.term, repos); } catch (e) {
                if (e && e.later) { out.later = true; break; }
                out.problem = e && e.status === 401 ? 'Codes has no GitHub token to search with' : 'GitHub did not answer the search';
                log.warn(`[workbench] a search for a mark's file failed: ${String(e && e.message).slice(0, 120)}`);
                break;
            }
            const worth = clue.weight * rarity(r.total);
            if (!worth) continue;
            for (const item of r.items) {
                const k = `${item.repository} ${item.path}`, f = files.get(k) || { repository: item.repository, file: item.path, url: item.url, score: 0, clues: [] };
                f.score += worth * kindOf(item.path);
                f.clues.push(clue);
                files.set(k, f);
            }
        }
        const order = (list) => list.sort((a, b) => b.score - a.score || (b.repository === repository) - (a.repository === repository) || a.file.localeCompare(b.file));
        // The best few are read: a file that writes the name into markup draws the thing, a stylesheet only shapes it.
        const best = order([...files.values()]).slice(0, MAX.files + 3);
        for (const f of best) {
            const text = await github.fileText(f.repository, f.file).catch(() => null);
            Object.assign(f, text ? lineOf(text, f.clues[0]) : { line: null, markup: false });
            if (f.markup) f.score *= 1.5;
            const said = text ? words.filter((w) => lineOf(text, w).line) : [];
            f.score += said.length * WEIGHT.word * kindOf(f.file);
            f.clues.push(...said);
        }
        for (const { line, ...f } of order(best).slice(0, MAX.files)) {
            const why = f.clues.slice(0, 3).map((c) => `${c.kind === 'rule' || c.kind === 'near' ? 'class' : c.kind === 'data' ? 'data attribute' : c.kind} ${quoted(c.term)}${c.kind === 'near' ? ' around it' : ''}`).join(', ');
            out.files.push({ repository: f.repository, file: f.file, line, why, url: f.url ? `${f.url.split('#')[0]}${line ? `#L${line}` : ''}` : null });
        }
        return out;
    }

    return { keyOf, find };
}

module.exports = { createWorkbenchFiles, cluesOf, kindOf, lineOf, SHARED };
