'use strict';
/**
 * Promotional API credit that runs out on a date is its own kind of reading, never a plan window (plan card 59,
 * W3-USAGE-04: "Distinguish promotional API credit expiry from harness plan reset").
 *
 * A plan window resets: what is used comes back at `resets_at`, and the spare planner uses a window up before that.
 * A credit grant (a trial, a bonus, a plan's monthly API credit) expires: what is left at `expires_at` is gone and
 * nothing comes back. Read as a window, an expiry would look like a reset that is about to free a full plan, and the
 * planner would start work on it. So a reading that is a credit leaves the machine as `credit_expiry`, beside the
 * windows, and Codes refuses one that arrives among the windows.
 *
 *   isCreditExpiry(item)   is a reported item a credit grant rather than a window?
 *                          (it has an expiry that reads as a date, and its kind, type or category says credit, grant,
 *                          promo, bonus or trial, or it has no reset); then creditExpiryOf(item) is never null
 *   creditExpiryOf(item, { declared })
 *                          → { kind: 'credit_expiry', name, balance, currency?, expires_at } or null (no readable date).
 *                          `declared` says the item came from a list that holds only credit grants (a login's
 *                          credit_grants): it is a credit whatever its labels and whatever other dates it carries, so
 *                          a grant with no kind and an unrelated reset still shows its own expiry.
 *
 *   budgetOf(item)         a credit as the budget it is for an agent with no plan window at all: { name, used, limit,
 *                          pct?, resets_at: null }, what it has used and never its expiry or reset as a reset; null for
 *                          a window or a credit that reports nothing used. A credit never blocks a plan window with room,
 *                          but when credits are all an agent reports, dropping a spent one would read as "no limit" to
 *                          the router and the fleet's dot (only name, used, limit and resets_at reach Codes).
 *
 * A date is read only when it is sure: epoch seconds or milliseconds, or an ISO date (a time needs its zone); an
 * impossible day, a zone-less time, a boolean, a list or a date past what Date holds is no date. A balance that is not
 * a number (false, '', []) is unknown (null), never 0. A blank field never hides a filled alias.
 *
 * Labels, numbers and a date only: never a key, an account or an order id.
 */

const KIND = 'credit_expiry';
const CREDIT = /credit|grant|promo|bonus|trial/i;
/** The fields that may name what an item is: any one of them saying credit makes it a credit, whatever the others say. */
const LABELS = ['kind', 'type', 'category'];
const EXPIRY = ['expires_at', 'expiresAt', 'expires'];
const RESET = ['resets_at', 'reset_at', 'resets', 'resetAt'];
const BALANCE = ['balance', 'remaining', 'amount_usd', 'amount'];

/** A field that says something: not missing, not blank. */
const has = (v) => v != null && !(typeof v === 'string' && !v.trim());
/** The first of a list of aliases that says something (a blank preferred field never hides a filled alternate). */
const first = (item, keys) => {
    for (const k of keys) if (has(item[k])) return item[k];
    return undefined;
};

/** Epoch milliseconds Date can hold (±8.64e15); anything past it is no date. */
const MAX_MS = 8.64e15;
const DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const leap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
/** An ISO 8601 date, or a date and time with its zone (Z or ±hh:mm): a time with no zone is read differently on each machine. */
const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2}))?$/i;

/** A date as an ISO string, or null when it cannot be read for sure. Never throws, never guesses. */
function isoOf(v) {
    let ms = null;
    if (typeof v === 'number' || (typeof v === 'string' && /^\s*\d{1,16}\s*$/.test(v))) {
        const n = Number(v);
        if (Number.isFinite(n) && n > 0) ms = n < 1e12 ? n * 1000 : n;
    } else if (typeof v === 'string') {
        const m = ISO.exec(v.trim());
        if (!m) return null;
        const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
        if (y < 1970 || mo < 1 || mo > 12 || d < 1 || d > (mo === 2 && leap(y) ? 29 : DAYS[mo - 1])) return null;
        const [h, mi, se] = [Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0)];
        if (h > 23 || mi > 59 || se > 59) return null;
        let offset = 0;
        if (m[8] && m[8].toUpperCase() !== 'Z') {
            const z = m[8].replace(':', '');
            const [oh, om] = [Number(z.slice(1, 3)), Number(z.slice(3, 5))];
            if (oh > 23 || om > 59) return null;
            offset = (z[0] === '-' ? -1 : 1) * (oh * 60 + om) * 60e3;
        }
        const frac = m[7] ? Math.floor(Number(m[7]) * 1000) : 0;
        ms = Date.UTC(y, mo - 1, d, h, mi, se, frac) - offset;
    }
    if (ms == null || !Number.isFinite(ms) || Math.abs(ms) > MAX_MS) return null;
    return new Date(ms).toISOString();
}

/** A balance: a number or a numeric string, zero or more; anything else (false, '', [], 'n/a') is unknown, never 0.
 *  Rounded to cents, unless that would overflow (n * 100 past what a number holds, e.g. 1e308): such a balance has no
 *  cents to round and stays as read, so a finite balance never turns into Infinity (which JSON stores as null). */
function balanceOf(v) {
    let n = NaN;
    if (typeof v === 'number') n = v;
    else if (typeof v === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(v)) n = Number(v);
    if (!Number.isFinite(n) || n < 0) return null;
    const cents = Math.round(n * 100) / 100;
    return Number.isFinite(cents) ? cents : n;
}

function isCreditExpiry(item) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    // Only an item whose expiry reads as a date is a credit: one taken out of the windows must leave as a credit
    // reading, or it vanishes, and a full window that vanished would let the router and the planner start work on a
    // spent plan. With no readable expiry it stays the window it says it is (a "credits" plan that resets is one).
    if (isoOf(first(item, EXPIRY)) == null) return false;
    if (LABELS.some((k) => typeof item[k] === 'string' && CREDIT.test(item[k]))) return true;
    return first(item, RESET) === undefined;
}

function creditExpiryOf(item, { declared = false } = {}) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    if (!declared && !isCreditExpiry(item)) return null;
    // Its own expiry only: a reset field on a credit is never read as the day it runs out.
    const expiresAt = isoOf(first(item, EXPIRY));
    if (!expiresAt) return null;
    const balance = balanceOf(first(item, BALANCE));
    const currency = typeof item.currency === 'string' && /^[A-Za-z]{3}$/.test(item.currency.trim()) ? item.currency.trim().toUpperCase() : null;
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 40) : 'API credit';
    return { kind: KIND, name, balance, ...(currency ? { currency } : {}), expires_at: expiresAt };
}

/** A finite number, or null. */
const numOf = (v) => (v == null || v === '' || typeof v === 'boolean' || !Number.isFinite(Number(v)) ? null : Number(v));

function budgetOf(item) {
    if (!isCreditExpiry(item)) return null;
    const used = numOf(first(item, ['used', 'used_percent', 'percent_used']));
    const limit = numOf(first(item, ['limit', 'total', 'max']));
    const pct = numOf(item.pct);
    if (used == null && pct == null) return null;
    const label = [item.name, item.label, item.id, item.window].find((v) => typeof v === 'string' && v.trim());
    // When it was read stays with it (fleet.js, spare.js: a reading of unknown age is never a fresh one).
    const readAt = typeof item.read_at === 'string' && item.read_at.trim() ? item.read_at.trim() : null;
    return { name: label ? label.trim().slice(0, 40) : 'API credit', used, limit, ...(pct != null ? { pct } : {}), resets_at: null, ...(readAt ? { read_at: readAt } : {}) };
}

module.exports = { KIND, isCreditExpiry, creditExpiryOf, budgetOf };
