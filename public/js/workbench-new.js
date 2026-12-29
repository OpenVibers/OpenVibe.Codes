'use strict';
/*
 * A note from a phone (GET /workbench/new, server/http/workbench.js): a picture marked by finger or mouse, each mark with
 * its own words, saved as the same note the Workbench extension writes, through the same API. A mark is kept as parts of
 * the picture (0 to 1 across and down) and drawn into the picture that is kept. Drawing never moves the page: the picture
 * takes every touch on it (touch-action: none). The picture is drawn anew before it goes, so what a phone wrote into the
 * file (where it was taken) does not go with it; Codes takes that out again in any case (server/domain/bare-picture.js).
 */
(function () {
    const form = document.querySelector('[data-wb-new]');
    if (!form) return;
    const $ = (s) => form.querySelector(s), canvas = $('.wb-canvas'), list = $('[data-wb-marks]'), problem = $('[data-wb-error]');
    const url = $('#wb-url'), same = $('[data-wb-same]'), none = $('[data-act="none"]'), undo = $('[data-act="undo"]'), redo = $('[data-act="redo"]');
    const KIND = { box: 'Box', arrow: 'Arrow', draw: 'Line', pin: 'Pin', words: 'Words' }, ALONE = ['pin', 'words'];
    const pic = 'pic_' + Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
    const back = [], forth = [];
    let img = null, tool = 'box', marks = [], high = 0, now = null;
    $('[data-wb-draw]').hidden = false;

    const tone = (name, other) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || other;
    function draw() {
        if (!img) return;
        const c = canvas.getContext('2d'), w = canvas.width, h = canvas.height, s = Math.max(w, h) / 400;
        const ink = tone('--danger', '#e11d48'), on = tone('--c4-on-accent', '#fff');
        c.clearRect(0, 0, w, h); c.drawImage(img, 0, 0, w, h);
        Object.assign(c, { lineWidth: 2 * s, strokeStyle: ink, lineCap: 'round', lineJoin: 'round', textBaseline: 'middle' });
        for (const m of now ? marks.concat(now) : marks) {
            const g = m.geo, x = g.x * w, y = g.y * h, x2 = g.x2 * w, y2 = g.y2 * h;
            c.beginPath();
            if (m.kind === 'box') c.strokeRect(Math.min(x, x2), Math.min(y, y2), Math.abs(x2 - x), Math.abs(y2 - y));
            else if (m.kind === 'arrow') {
                const a = Math.atan2(y2 - y, x2 - x), l = 9 * s;
                c.moveTo(x, y); c.lineTo(x2, y2); c.lineTo(x2 - l * Math.cos(a - 0.5), y2 - l * Math.sin(a - 0.5));
                c.moveTo(x2, y2); c.lineTo(x2 - l * Math.cos(a + 0.5), y2 - l * Math.sin(a + 0.5)); c.stroke();
            } else if (m.kind === 'draw') { g.points.forEach(([px, py], i) => (i ? c.lineTo(px * w, py * h) : c.moveTo(px * w, py * h))); c.stroke(); }
            else if (m.kind === 'words' && m.words) {
                const t = m.words.split('\n')[0].slice(0, 60);
                c.font = `600 ${8 * s}px system-ui, sans-serif`; c.fillStyle = ink; c.fillRect(x + 7 * s, y - 6 * s, c.measureText(t).width + 6 * s, 12 * s);
                c.textAlign = 'start'; c.fillStyle = on; c.fillText(t, x + 10 * s, y);
            }
            if (!m.n) continue;
            c.beginPath(); c.fillStyle = ink; c.arc(x, y, 7 * s, 0, 7); c.fill();
            c.font = `700 ${8 * s}px system-ui, sans-serif`; c.textAlign = 'center'; c.fillStyle = on; c.fillText(String(m.n), x, y);
        }
    }

    /** A mark keeps its number for good, as in the extension: undoing 3 and drawing again makes 4. */
    const put = (m) => { marks = marks.concat(m).sort((a, b) => a.n - b.n); }, drop = (m) => { marks = marks.filter((x) => x !== m); };
    function step(undoIt, redoIt) { back.push({ undo: undoIt, redo: redoIt }); forth.length = 0; redoIt(); shown(); }
    function shown() {
        undo.disabled = !back.length; redo.disabled = !forth.length;
        list.replaceChildren(...marks.map((m) => {
            const li = document.createElement('li'), n = document.createElement('span'), words = document.createElement('textarea'), del = document.createElement('button');
            n.className = 'wb-n'; n.textContent = m.n;
            Object.assign(words, { rows: 2, maxLength: 1000, value: m.words, placeholder: `${KIND[m.kind]}: what about it?` });
            words.setAttribute('aria-label', `Words for mark ${m.n}`);
            words.addEventListener('input', () => { m.words = words.value; if (m.kind === 'words') draw(); });
            Object.assign(del, { type: 'button', className: 'c4-button c4-button-light', textContent: 'Delete' });
            del.setAttribute('aria-label', `Delete mark ${m.n}`);
            del.addEventListener('click', () => step(() => put(m), () => drop(m)));
            li.append(n, words, del);
            return li;
        }));
        draw();
    }
    undo.addEventListener('click', () => { const s = back.pop(); if (s) { s.undo(); forth.push(s); } shown(); });
    redo.addEventListener('click', () => { const s = forth.pop(); if (s) { s.redo(); back.push(s); } shown(); });
    form.querySelectorAll('[data-tool]').forEach((b) => b.addEventListener('click', () => {
        tool = b.dataset.tool;
        form.querySelectorAll('[data-tool]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    }));

    const at = (e) => {
        const r = canvas.getBoundingClientRect(), f = (v) => Math.round(Math.min(1, Math.max(0, v)) * 1e4) / 1e4;
        return [f((e.clientX - r.left) / r.width), f((e.clientY - r.top) / r.height)];
    };
    canvas.addEventListener('pointerdown', (e) => {
        if (!img || now) return;
        e.preventDefault(); canvas.setPointerCapture(e.pointerId);
        const [x, y] = at(e);
        now = { kind: tool, words: '', geo: { picture: pic, x, y, x2: x, y2: y, ...(tool === 'draw' ? { points: [[x, y]] } : {}) }, pointer: e.pointerId };
        draw();
    });
    canvas.addEventListener('pointermove', (e) => {
        if (!now || e.pointerId !== now.pointer) return;
        const [x, y] = at(e), g = now.geo, last = g.points && g.points[g.points.length - 1];
        g.x2 = x; g.y2 = y;
        if (last && g.points.length < 300 && Math.hypot(x - last[0], y - last[1]) > 0.004) g.points.push([x, y]);
        draw();
    });
    const end = (e) => {
        if (!now || e.pointerId !== now.pointer) return;
        const m = now, g = m.geo;
        now = null; delete m.pointer;
        if (e.type === 'pointercancel' || (!ALONE.includes(m.kind) && Math.hypot(g.x2 - g.x, g.y2 - g.y) < 0.01)) return draw();
        if (ALONE.includes(m.kind)) { delete g.x2; delete g.y2; }
        m.n = ++high; m.id = `m${m.n}`;
        step(() => drop(m), () => put(m));
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);

    function picture(next) {
        img = next;
        canvas.hidden = $('[data-wb-tools]').hidden = none.hidden = !next;
        if (next) {
            const k = Math.min(1, 2400 / Math.max(next.naturalWidth, next.naturalHeight));
            canvas.width = Math.round(next.naturalWidth * k); canvas.height = Math.round(next.naturalHeight * k);
        } else { marks = []; back.length = forth.length = 0; }
        shown();
    }
    $('#wb-pic').addEventListener('change', (e) => {
        const f = e.target.files && e.target.files[0], i = new Image();
        if (!f) return;
        const src = URL.createObjectURL(f);
        i.onload = () => { URL.revokeObjectURL(src); picture(i); };
        i.onerror = () => { URL.revokeObjectURL(src); say('That file is not a picture this phone can show'); };
        i.src = src;
    });
    none.addEventListener('click', () => picture(null));

    /** Unfinished notes about the same page, from the shared list. */
    async function looked() {
        let u;
        try { u = new URL(url.value.trim()); } catch { same.hidden = true; return; }
        const r = await fetch(`/api/v1/workbench/notes?${new URLSearchParams({ site: u.hostname, status: 'unfinished', limit: '50' })}`, { credentials: 'same-origin' }).catch(() => null);
        const notes = r && r.ok ? (await r.json()).notes.filter((n) => { try { return new URL(n.url).pathname === u.pathname; } catch { return false; } }).slice(0, 5) : [];
        same.hidden = !notes.length;
        same.replaceChildren(...(notes.length ? [document.createTextNode('Somebody already marked this page: ')] : []), ...notes.flatMap((n, i) => {
            const a = document.createElement('a');
            a.href = `/workbench/${encodeURIComponent(n.id)}`; a.textContent = n.title;
            return i ? [document.createTextNode(' · '), a] : [a];
        }));
    }
    url.addEventListener('change', looked);
    if (url.value) looked();

    const say = (t) => { problem.textContent = t; problem.hidden = !t; };
    async function send(path, body, type) {
        const r = await fetch(`/api/v1/workbench/notes/${path}`, { method: 'PUT', credentials: 'same-origin', headers: { 'content-type': type }, body });
        if (!r.ok) throw new Error(((await r.json().catch(() => null)) || {}).detail || `Codes answered ${r.status}`);
    }
    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const f = form.elements, id = f.id.value, button = form.querySelector('[type="submit"]');
        if (!f.text.value.trim() && !f.use.value.trim() && !marks.length) return say('Write what is wrong, or mark the picture');
        button.disabled = true; say('');
        try {
            const page = { url: url.value.trim(), title: f.title.value, width: screen.width, height: screen.height, ratio: devicePixelRatio, touch: matchMedia('(pointer: coarse)').matches, theme: matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark' };
            const note = { at: new Date().toISOString(), text: f.text.value, want: '', use: f.use.value, page, marks: marks.map((m) => ({ id: m.id, n: m.n, kind: m.kind, words: m.words, on: null, geo: m.geo })) };
            await send(id, JSON.stringify({ note }), 'application/json');
            if (img) {
                draw();
                let blob = await new Promise((r) => canvas.toBlob(r, 'image/webp', 0.9));
                if (!blob || blob.size > 9e6) blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
                await send(`${id}/pictures/${pic}?name=${encodeURIComponent('The picture with its marks')}`, blob, blob.type);
            }
            location.assign(`/workbench/${encodeURIComponent(id)}`);
        } catch (err) { say(String((err && err.message) || err)); button.disabled = false; }
    });
})();
