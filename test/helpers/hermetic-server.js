'use strict';

// Install before booting the app, including in the size-budget server subprocess.
const fs = require('node:fs');
const dns = require('node:dns');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codes-test-home-'));
process.env.NODE_ENV = 'test';
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.XDG_CONFIG_HOME = path.join(home, '.config');
// A localhost proxy must not make a production URL look like a local request to the socket guard.
for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NODE_USE_ENV_PROXY']) {
    delete process.env[k];
}

const loopback = new net.BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');
const connect = net.Socket.prototype.connect;
const refused = new Set();

const addressOf = (host) => typeof host === 'string' ? host.replace(/^\[|\]$/g, '') : '';
const isLocalName = (host) => typeof host === 'string' && /^localhost\.?$/i.test(host);
const isLoopback = (address) => {
    const family = net.isIP(address);
    return !!family && loopback.check(address, family === 6 ? 'ipv6' : 'ipv4');
};

function deny(host) {
    const label = /^[\w.:[\]-]{1,120}$/.test(host) ? host : '(invalid host)';
    if (!refused.has(label)) {
        refused.add(label);
        // Even a subprocess stopped by its parent has already reported the refusal.
        fs.writeSync(2, 'Non-loopback Codes test connection refused before dial: ' + label + '\n');
    }
    return Object.assign(new Error('Non-loopback Codes test connection refused: ' + label), { code: 'ERR_CODES_TEST_EGRESS' });
}

// Refuse a public URL before Node can send it through a local proxy or dispatcher.
const fetch0 = globalThis.fetch;
globalThis.fetch = async function (input, init) {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.protocol === 'http:' || url.protocol === 'https:') lookupTarget(url.hostname);
    return fetch0(input, init);
};

// The custom repository reader asks dns.lookup before making a request. Do not let that preflight reach DNS either.
function lookupTarget(host, options) {
    if (isLocalName(host)) {
        const family = typeof options === 'number' ? options : options?.family;
        return family === 6 || family === 'IPv6' ? '::1' : '127.0.0.1';
    }
    const address = addressOf(host);
    if (!isLoopback(address)) throw deny(address);
    return address;
}
const lookup = dns.lookup;
dns.lookup = function (host, options, callback) {
    if (typeof options === 'function') { callback = options; options = {}; }
    let address;
    try { address = lookupTarget(host, options); }
    catch (err) { process.nextTick(callback, err); return {}; }
    return lookup(address, options, callback);
};
const promiseLookup = dns.promises.lookup;
dns.promises.lookup = async (host, options) => promiseLookup(lookupTarget(host, options), options);

// All in-process HTTP clients (including Undici/fetch, HTTP, and TLS) reach this before DNS or the socket dial.
net.Socket.prototype.connect = function (...args) {
    const flat = Array.isArray(args[0]) ? args[0] : args;
    const first = flat[0];
    const opts = first && typeof first === 'object' ? first
        : typeof first === 'string' && Number.isNaN(Number(first)) ? { path: first }
            : { port: first, host: typeof flat[1] === 'string' ? flat[1] : null };
    const host = opts.host || 'localhost';
    // Local IPC is not a network connection. Test localhost is pinned rather than trusting a caller's lookup or DNS.
    if (opts.path && opts.port == null && !opts.host) return connect.apply(this, args);
    let address;
    try { address = lookupTarget(host, opts); }
    catch (err) {
        // Match the async socket contract. Catching this error does not let a test pass after trying to dial out.
        this.destroy(err);
        return this;
    }
    if (host === address) return connect.apply(this, args);
    const callback = flat.find((arg) => typeof arg === 'function');
    return connect.call(this, { ...opts, host: address }, callback);
};

process.on('exit', () => {
    try { fs.rmSync(home, { recursive: true, force: true }); }
    finally {
        if (refused.size) process.exitCode = 1;
    }
});
