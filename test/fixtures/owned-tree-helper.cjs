'use strict';

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

// The birth stamp and state identify a particular process, not the current holder of its PID.
// A zombie has already stopped executing, but kill(pid, 0) alone still succeeds for it.
function describe(pid) {
    if (!Number.isSafeInteger(pid) || pid < 2) return null;
    if (process.platform === 'linux') {
        let stat;
        try { stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8'); }
        catch (err) { if (err.code === 'ENOENT' || err.code === 'ESRCH') return null; throw err; }
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        return { pid, state: fields[0], born: fields[19] };
    }
    const ps = spawnSync('ps', ['-p', String(pid), '-o', 'stat=', '-o', 'lstart='], { encoding: 'utf8' });
    const line = ps.stdout?.trim().match(/^(\S+)\s+(.+)$/);
    return line ? { pid, state: line[1], born: line[2] } : null;
}

function stillRunning(original, current = describe(original.pid)) {
    return Boolean(current && current.pid === original.pid && current.born === original.born && !/^[ZXx]/.test(current.state));
}

if (require.main === module) {
    const file = process.argv[2];
    const identity = describe(process.pid);
    if (!identity || !identity.born) throw new Error('cannot identify the synthetic process');
    fs.writeFileSync(file + '.tmp', JSON.stringify(identity));
    fs.renameSync(file + '.tmp', file);
    if (process.argv[3] === 'ignore-term') process.on('SIGTERM', () => {});
    setTimeout(() => {}, 20_000);
}

module.exports = { describe, stillRunning };
