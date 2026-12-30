/*
 * Run locally (server/http/run.js): the live lines of a running task and the colours of a finished patch.
 * With openvibe-shared/agent-session.js on the page (the task page loads it), the lines become the agents' session:
 * steps grouped, each step's command, change and output (live), helpers, hand-offs and the plan; a finished task's
 * page shows the session its result kept. Without it, the plain list below.
 * The lines come from the task's own event stream (/run/tasks/:id/events, Run's job stream through Codes): `output`
 * events carry the job's stdout, one JSON object per line (harness/job.js), `state` the job's state, `end` its end.
 * Everything is put on the page as text, never as HTML.
 */
(function () {
    'use strict';
    // The start form's price line (plan 3.6): the chosen model's own words (its price per million output tokens, or
    // that it is free), before Start.
    var picker = document.querySelector('[data-run-model]');
    var priceLine = document.querySelector('[data-run-price]');
    if (picker && priceLine) {
        var idle = priceLine.textContent;
        picker.addEventListener('change', function () {
            var o = picker.options[picker.selectedIndex];
            var line = o && o.value ? o.getAttribute('data-run-line') : '';
            priceLine.textContent = line || idle;
        });
    }
    var LABEL = {
        queued: 'Waiting for your machine', placed: 'Sent to your machine', running: 'Running', succeeded: 'Finished',
        failed: 'Failed', cancelled: 'Cancelled', expired: 'Expired (no machine took it in time)',
    };

    function line(log, cls, text) {
        var li = document.createElement('li');
        li.className = cls;
        li.textContent = text;
        log.appendChild(li);
        log.scrollTop = log.scrollHeight;
    }

    function show(log, doc) {
        switch (doc.t) {
        case 'step': return line(log, 'step', '· ' + doc.text);
        case 'agent': return line(log, 'agent', '▶ ' + doc.agent + (doc.model ? ' (' + doc.model + ')' : ''));
        case 'handoff': return line(log, 'handoff', 'handing over from ' + doc.from + ': ' + doc.reason);
        case 'text': return line(log, 'text', doc.text);
        case 'tool': return line(log, 'tool', '  calls ' + doc.name + (doc.what ? ' ' + doc.what : ''));
        case 'note': return line(log, 'note', '! ' + doc.text);
        case 'done': return line(log, doc.ok ? 'step' : 'note', (doc.ok ? '✔ done' : '✗ ' + (doc.text || 'not done')) + ' (' + Math.round((doc.duration_ms || 0) / 1000) + ' s)');
        default: return undefined;
        }
    }

    // AG-UI is the task's durable run timeline. EventSource keeps the last SSE id on reconnect,
    // so a dropped connection resumes without repeating steps or losing streamed text.
    function agentRun(section, host, oldView) {
        var id = (section.getAttribute('data-run-id') || '').trim();
        if (!id || !window.OpenVibeAgentSession || !window.EventSource) return;
        var url = '/api/v1/runs/' + encodeURIComponent(id);
        fetch(url, { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (run) {
            if (!run || !host.isConnected) return;
            if (oldView) oldView.destroy();
            host.textContent = '';
            // A Run job on the person's machine cannot be interrupted mid-run, so a message to a live task waits
            // for the next attempt (POST /message, 202); the reload shows it waiting under Live.
            var live = section.hasAttribute('data-events');
            var view = window.OpenVibeAgentSession.mount(host, {
                title: run.title || section.getAttribute('data-title') || 'Task', status: run.status || 'running',
                follow: live, files: false,
                sayPlaceholder: live ? 'Message the run: it starts the next attempt' : undefined,
                onSend: section.getAttribute('data-owner') === '1' ? function (text) {
                    return fetch('/api/v1/tasks/' + encodeURIComponent(id) + (live ? '/message' : '/continue'), {
                        method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ note: text })
                    }).then(function (r) {
                        if (!r.ok) throw new Error('The task could not take the message yet.');
                        if (r.status === 202) window.location.reload();
                    });
                } : undefined
            });
            section.dataset.agentUi = '1';
            var source = new EventSource(url + '/events');
            ['RUN_STARTED', 'RUN_FINISHED', 'RUN_ERROR', 'STEP_STARTED', 'STEP_FINISHED', 'TEXT_MESSAGE_START',
                'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END', 'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END',
                'TOOL_CALL_RESULT', 'REASONING_START', 'REASONING_MESSAGE_START', 'REASONING_MESSAGE_CONTENT',
                'REASONING_MESSAGE_END', 'REASONING_END', 'REASONING_ENCRYPTED_VALUE', 'STATE_SNAPSHOT', 'STATE_DELTA',
                'ACTIVITY_SNAPSHOT', 'ACTIVITY_DELTA', 'CUSTOM'].forEach(function (type) {
                source.addEventListener(type, function (e) {
                    try { view.push(JSON.parse(e.data)); } catch (err) { /* one malformed event cannot stop the run */ }
                    if (type === 'RUN_FINISHED' || type === 'RUN_ERROR') source.close();
                });
            });
            window.addEventListener('pagehide', function () { source.close(); }, { once: true });
        }).catch(function () { /* the saved session remains available */ });
    }

    function follow(section) {
        var log = section.querySelector('[data-log]');
        var pill = document.querySelector('.run-pill[data-state]');
        var buffer = '';
        if (!log || !window.EventSource) return;
        var view = null;
        if (window.OpenVibeAgentSession) {
            var host = document.createElement('div');
            log.parentNode.replaceChild(host, log);
            view = window.OpenVibeAgentSession.mount(host, { title: section.getAttribute('data-title') || 'Task', status: 'queued', empty: 'Waiting for your machine to take the task…' });
            log = null;
            agentRun(section, host, { destroy: function () { view.destroy(); } });
        }
        var source = new EventSource(section.getAttribute('data-events'));
        source.addEventListener('output', function (e) {
            var doc;
            try { doc = JSON.parse(e.data); } catch (err) { return; }
            buffer += doc.chunk || '';
            var parts = buffer.split('\n');
            buffer = parts.pop();
            parts.forEach(function (raw) {
                if (!raw.trim()) return;
                var doc;
                try { doc = JSON.parse(raw); } catch (err) { doc = null; }
                if (view) { if (doc && section.dataset.agentUi !== '1') view.push(doc); return; }
                if (doc) show(log, doc); else line(log, 'tool', raw);
            });
        });
        source.addEventListener('state', function (e) {
            try {
                var s = JSON.parse(e.data).state;
                if (LABEL[s]) lastState = s;
                if (pill && LABEL[s]) { pill.textContent = LABEL[s]; pill.className = 'run-pill run-pill-' + s; }
                if (view && section.dataset.agentUi !== '1') view.status(s, LABEL[s]);
            } catch (err) { /* ignore */ }
        });
        var lastState = section.getAttribute('data-state') || 'queued';
        source.addEventListener('end', function () {
            source.close();
            settle(section, function (state) {
                lastState = state;
                if (view && section.dataset.agentUi !== '1') view.status(state, LABEL[state] || state);
            });
            // Switch from live streaming to replay without a full reload: the session lines are read back from
            // /run/tasks/:id/session.json and pushed into the same agent-session view.
            if (view && window.fetch && section.dataset.agentUi !== '1') {
                var sessionBase = section.getAttribute('data-events').replace('/events', '/session.json');
                fetch(sessionBase + '?after=0', { credentials: 'same-origin' })
                    .then(function (r) { return r.json(); })
                    .then(function (data) {
                        if (!data || !Array.isArray(data.lines)) return;
                        var lines = data.lines.map(function (l) { return l.body; });
                        view.pushAll(lines);
                        view.status(lastState, LABEL[lastState] || lastState);
                        // A busy picture can sit on any page (500 lines each): the rest of the session is read before
                        // looking for one, so a picture past the first page still comes back.
                        var rest = data.has_more && data.next_after > 0
                            ? readSession(sessionBase, data.next_after, [], SESSION_PAGES - 1).catch(function () { return null; })
                            : Promise.resolve([]);
                        return rest.then(function (more) {
                            whenPicturesFree(section, lines.concat(more || []), function (fresh) {
                                view.destroy();
                                view = mountLines(host, section, lastState, fresh);
                            });
                        });
                    })
                    .catch(function () { /* leave the streamed lines as they are */ });
            }
        });
        source.onerror = function () {
            // The stream ended or could not open (Run busy or down): the page itself shows where the task is, so it is
            // reloaded, not too often while the stream stays away.
            if (source.readyState === 2) setTimeout(function () { window.location.reload(); }, 15000);
        };
    }

    /**
     * The job's end is only a cue: Codes writes how the task ended after the job's stream closes (server/http/run.js
     * reads the result then), and a hand-over starts another job. So the task's own page is read again, as its viewer
     * (the same check as the page), and this page follows it: the state pill, the timeline with how it ended, and
     * Cancel only while the server still draws it. A task the server still has live is read again (0.4 s, 0.9 s, then
     * twice as long each time) and then the page is drawn again, which joins the stream of whatever job runs now; a
     * newer attempt running (a hand-over) draws the page again at once. One read at a time; nothing lands on a page
     * that is gone.
     */
    function settle(section, onState) {
        var events = section.getAttribute('data-events') || '';
        var url = events.replace(/\/events$/, '');
        if (!url || url === events || !window.fetch || !window.DOMParser) return;
        var gone = function () { return section.isConnected === false; };
        var attemptsOf = function (doc) {
            var t = doc.querySelector('[data-timeline]');
            return t ? Number(t.getAttribute('data-attempts')) || 0 : 0;
        };
        var read = function (wait) {
            if (gone()) return;
            fetch(url, { headers: { Accept: 'text/html' }, credentials: 'same-origin' })
                .then(function (r) { return r.ok ? r.text() : ''; })
                .then(function (text) {
                    if (gone()) return;
                    if (!text) { window.location.reload(); return; }
                    var doc = new window.DOMParser().parseFromString(text, 'text/html');
                    var freshPill = doc.querySelector('.run-pill[data-state]');
                    var pill = document.querySelector('.run-pill[data-state]');
                    if (!freshPill) { window.location.reload(); return; }
                    if (doc.querySelector('[data-events]')) {
                        if (attemptsOf(doc) > attemptsOf(document)) { window.location.reload(); return; }
                        if (wait > 8000) window.location.reload(); else setTimeout(function () { read(wait * 2); }, wait);
                        return;
                    }
                    if (pill) { pill.className = freshPill.className; pill.textContent = freshPill.textContent; }
                    var timeline = document.querySelector('[data-timeline]');
                    var freshTimeline = doc.querySelector('[data-timeline]');
                    if (timeline && freshTimeline) timeline.innerHTML = freshTimeline.innerHTML;
                    // A finished task has nothing left to cancel: the server's page has no Cancel, and neither has this one.
                    document.querySelectorAll('form[action$="/cancel"]').forEach(function (f) {
                        if (!doc.querySelector('form[action="' + f.getAttribute('action') + '"]')) f.hidden = true;
                    });
                    var state = (/run-pill-([a-z]+)/.exec(freshPill.className) || [])[1];
                    if (state && LABEL[state]) onState(state);
                })
                .catch(function () { if (!gone()) window.location.reload(); });
        };
        setTimeout(function () { read(900); }, 400);
    }

    /** A finished session's lines, drawn in a new view. */
    function mountLines(host, section, state, lines) {
        var view = window.OpenVibeAgentSession.mount(host, { title: section.getAttribute('data-title') || 'Task', status: 'running', follow: false });
        view.pushAll(lines);
        view.status(state, LABEL[state] || state);
        return view;
    }

    /**
     * A picture Media was too busy to sign comes back with `busy: true`, `retry_after` (seconds) and no URL, and the
     * view leaves it out. Once Media's wait has passed, session.json is read again and, when a picture has come back,
     * the session is drawn again: the picture shows without a reload. At most BUSY_TRIES reads, each 1 to 60 s apart.
     */
    var BUSY_TRIES = 3;
    var SESSION_PAGES = 20;
    function busyPictures(lines) {
        var n = 0, wait = 0;
        (lines || []).forEach(function (l) {
            (l && Array.isArray(l.attachments) ? l.attachments : []).forEach(function (a) {
                if (!a || !a.busy || a.url) return;
                n++;
                wait = Math.max(wait, Math.min(60, Math.max(1, Math.ceil(Number(a.retry_after)) || 5)));
            });
        });
        return { n: n, wait: wait };
    }

    /**
     * Whether a picture that was busy has come back signed. A session read back with fewer busy pictures is not enough:
     * one whose lines were deleted meanwhile (retention) has none, and drawing it would empty the page.
     */
    function cameBack(before, fresh) {
        var busy = Object.create(null);
        (before || []).forEach(function (l) {
            (l && Array.isArray(l.attachments) ? l.attachments : []).forEach(function (a) { if (a && a.busy && !a.url && a.media) busy[a.media] = true; });
        });
        return (fresh || []).some(function (l) {
            return (l && Array.isArray(l.attachments) ? l.attachments : []).some(function (a) { return a && a.url && !a.busy && busy[a.media] === true; });
        });
    }

    /**
     * Every line of the session, page by page (500 lines a page), as the page drew them: session.json also carries
     * the stream's state and end lines, which the page leaves out (linesForRow). A session not read whole within
     * SESSION_PAGES pages, or one whose pages stop moving on, is null: a part of it is never drawn in place of it all.
     */
    function readSession(url, after, into, pages) {
        return fetch(url + '?after=' + after, { credentials: 'same-origin' })
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (data) {
                if (!data || !Array.isArray(data.lines)) return null;
                data.lines.forEach(function (l) { if (l && l.kind !== 'state' && l.kind !== 'end') into.push(l.body); });
                if (!data.has_more) return into;
                if (pages > 1 && data.next_after > after) return readSession(url, data.next_after, into, pages - 1);
                return null;
            });
    }

    function whenPicturesFree(section, lines, redraw, tries) {
        tries = tries || 0;
        var busy = busyPictures(lines);
        var id = (section.getAttribute('data-run-id') || '').trim();
        if (!busy.n || !id || !window.fetch || tries >= BUSY_TRIES) return;
        setTimeout(function () {
            if (section.isConnected === false || section.dataset.agentUi === '1') return;
            readSession('/run/tasks/' + encodeURIComponent(id) + '/session.json', 0, [], SESSION_PAGES).then(function (fresh) {
                if (!fresh || section.dataset.agentUi === '1') return;
                if (cameBack(lines, fresh)) redraw(fresh);
                whenPicturesFree(section, fresh, redraw, tries + 1);
            }).catch(function () { /* the session stays as it is */ });
        }, busy.wait * 1000);
    }

    function colour(pre) {
        var lines = pre.textContent.split('\n');
        pre.textContent = '';
        lines.forEach(function (text, i) {
            var span = document.createElement('span');
            if (/^\+(?!\+\+)/.test(text)) span.className = 'add';
            else if (/^-(?!--)/.test(text)) span.className = 'del';
            else if (/^@@/.test(text)) span.className = 'hunk';
            span.textContent = text + (i < lines.length - 1 ? '\n' : '');
            pre.appendChild(span);
        });
    }

    /** A finished task: the session its result kept (lines 1.1), read whole. */
    function replay(section) {
        var data = section.querySelector('[data-session-log]');
        var into = section.querySelector('[data-session-view]');
        if (!data || !into || !window.OpenVibeAgentSession) { section.hidden = true; return; }
        var lines;
        try { lines = JSON.parse(data.textContent); } catch (err) { section.hidden = true; return; }
        var state = section.getAttribute('data-state');
        var view = mountLines(into, section, state, lines);
        whenPicturesFree(section, lines, function (fresh) {
            view.destroy();
            view = mountLines(into, section, state, fresh);
        });
        // The AG-UI view replaces whichever session view is on the page by then.
        agentRun(section, into, { destroy: function () { view.destroy(); } });
    }

    document.querySelectorAll('[data-events]').forEach(follow);
    document.querySelectorAll('[data-session]').forEach(replay);
    document.querySelectorAll('[data-patch]').forEach(colour);
})();
