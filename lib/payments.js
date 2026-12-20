'use strict';

// Tolerance for clock difference between this server and GoBiz.
const CLOCK_GRACE_MS = 30 * 1000;

function journalRef(h) {
    return h.reference_id || h.id || `${h.time}:${h.amount}`;
}

// Find the earliest journal entry that matches the amount, happened after the
// QRIS was created, and is not already claimed by another QRIS.
function matchPayment(store, merchantId, hits, amount, sinceMs, owner) {
    const amountMinor = amount * 100;
    const candidates = hits
        .filter((h) => Number(h.amount) === amountMinor && new Date(h.time).getTime() >= sinceMs - CLOCK_GRACE_MS)
        .sort((a, b) => new Date(a.time) - new Date(b.time));
    for (const h of candidates) {
        const ref = journalRef(h);
        const holder = store.claimOwner(merchantId, ref);
        if (holder && holder !== owner) continue;
        if (store.claim(merchantId, ref, owner)) return h;
    }
    return null;
}

// Small public view of a journal entry (no internal GoBiz metadata).
function paymentSummary(h) {
    if (!h) return null;
    return {
        reference_id: journalRef(h),
        amount: Number(h.amount) / 100,
        time: h.time,
        payment_type: h.metadata?.transaction?.payment_type || null,
        issuer: h.metadata?.transaction?.issuer || h.metadata?.transaction?.acquirer || null
    };
}

module.exports = { CLOCK_GRACE_MS, matchPayment, journalRef, paymentSummary };
