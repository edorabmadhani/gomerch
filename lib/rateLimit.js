'use strict';

// Small fixed-window in-memory rate limiter. Good enough for a single process
// (localhost / one VPS). On serverless each instance has its own counters.

function createLimiter({ windowMs, max, keyFn, message }) {
    const hits = new Map();
    let lastSweep = Date.now();

    function sweep(now) {
        if (now - lastSweep < windowMs) return;
        lastSweep = now;
        for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
    }

    return function rateLimit(req, res, next) {
        const key = keyFn(req);
        if (key == null) return next();
        const now = Date.now();
        sweep(now);
        let entry = hits.get(key);
        if (!entry || entry.reset <= now) {
            entry = { count: 0, reset: now + windowMs };
            hits.set(key, entry);
        }
        entry.count++;
        if (entry.count > max) {
            const retry = Math.ceil((entry.reset - now) / 1000);
            res.set('Retry-After', String(retry));
            return res.status(429).json({
                success: false,
                code: 'RATE_LIMITED',
                error: message || `Terlalu banyak request. Coba lagi dalam ${retry} detik.`
            });
        }
        next();
    };
}

const byIp = (prefix) => (req) => `${prefix}:${req.ip}`;

module.exports = { createLimiter, byIp };
