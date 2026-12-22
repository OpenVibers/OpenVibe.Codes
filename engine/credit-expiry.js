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
 *                          (its kind/type says credit, grant, promo, bonus or trial; or it has an expiry and no reset)
 *   creditExpiryOf(item)   → { kind: 'credit_expiry', name, balance, currency?, expires_at } or null (no readable date)
 *
 * Labels, numbers and a date only: never a key, an account or an order id.
 */

const KIND = 'credit_expiry';
const CREDIT = /credit|grant|promo|bonus|trial/i;

const has = (v) => v != null && v !== '';
const isoOf = (v) => {
    if (!has(v)) return null;
    const n = Number(v);
    const ms = Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : Date.parse(String(v));
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

function isCreditExpiry(item) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    if (CREDIT.test(String(item.kind ?? item.type ?? ''))) return true;
    const expires = has(item.expires_at) || has(item.expiresAt) || has(item.expires);
    const resets = has(item.resets_at) || has(item.reset_at) || has(item.resets) || has(item.resetAt);
    return expires && !resets;
}

function creditExpiryOf(item) {
    if (!isCreditExpiry(item)) return null;
    const expiresAt = isoOf(item.expires_at ?? item.expiresAt ?? item.expires);
    if (!expiresAt) return null;
    const raw = item.balance ?? item.remaining ?? item.amount_usd ?? item.amount;
    const n = has(raw) ? Number(raw) : NaN;
    const currency = typeof item.currency === 'string' && /^[A-Za-z]{3}$/.test(item.currency) ? item.currency.toUpperCase() : null;
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 40) : 'API credit';
    return { kind: KIND, name, balance: Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null, ...(currency ? { currency } : {}), expires_at: expiresAt };
}

module.exports = { KIND, isCreditExpiry, creditExpiryOf };
