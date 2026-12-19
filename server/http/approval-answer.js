'use strict';

const WAIT_MS = 20_000;
const EXPIRED = Symbol('approval deadline');
const systemClock = { now: () => performance.now(), setTimeout, clearTimeout };

/** One deadline for task ownership, the initial read and every refresh of a pending approval. */
function createApprovalAnswer({ ownTask, approvalId, approvals, problem, waitPollMs, clock = systemClock }) {
    return async (req, res) => {
        const until = clock.now() + WAIT_MS;
        const aid = String(req.params.aid);
        const notFound = () => problem(req, res, 404, 'approval.not_found', 'no such approval');
        const unavailable = () => {
            res.set('Retry-After', '1');
            return problem(req, res, 503, 'approval.unavailable', 'approval lookup timed out; try again');
        };
        async function read(start) {
            const left = until - clock.now();
            if (left <= 0) return EXPIRED;
            let timer;
            try {
                const timeout = new Promise((resolve) => { timer = clock.setTimeout(() => resolve(EXPIRED), Math.ceil(left)); });
                // The race also observes a database rejection after the response has left.
                const row = await Promise.race([timeout, start()]);
                return clock.now() >= until ? EXPIRED : row;
            } catch (err) {
                if (clock.now() >= until) return EXPIRED;
                throw err;
            } finally {
                clock.clearTimeout(timer);
            }
        }

        if (!approvalId.test(aid)) return notFound();
        const task = await read(() => ownTask(req, req.params.id));
        if (task === EXPIRED) return unavailable();
        if (!task) return notFound();

        const get = () => approvals.get(task.id, aid);
        let found = await read(get);
        if (found === EXPIRED) return unavailable();
        const wait = String(req.query.wait || '1') !== '0';
        while (found && !found.decision && wait && clock.now() < until) {
            const delay = Math.min(waitPollMs, until - clock.now());
            if (delay <= 0) break;
            await new Promise((resolve) => clock.setTimeout(resolve, Math.ceil(delay)));
            const next = await read(get);
            if (next === EXPIRED) break;  // answer with the last known pending state, not a late decision
            found = next;
        }
        if (!found) return notFound();
        return res.json(approvals.present(found));
    };
}

module.exports = { createApprovalAnswer };
