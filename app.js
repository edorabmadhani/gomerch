const express = require('express');
const path = require('path');
const crypto = require('crypto');
const GoMerchant = require('./GoMerchant');
const { validateQris, parseAmount, qrisKey } = require('./lib/qris');
const { QrisStore } = require('./lib/qrisStore');
const { createLimiter, byIp } = require('./lib/rateLimit');
const { Storage } = require('./lib/storage');
const { Integration } = require('./lib/integration');
const { CLOCK_GRACE_MS, matchPayment } = require('./lib/payments');
const mountIntegrationRoutes = require('./routes/integration');
const MAX_TOKEN_LEN = 8192;

class ValidationError extends Error {
    constructor(message) { super(message); this.isValidation = true; }
}

function requireString(value, name, { max = MAX_TOKEN_LEN, pattern } = {}) {
    if (typeof value !== 'string' || !value.trim()) throw new ValidationError(`${name} wajib diisi`);
    if (value.length > max) throw new ValidationError(`${name} terlalu panjang`);
    if (pattern && !pattern.test(value)) throw new ValidationError(`${name} tidak valid`);
    return value.trim();
}

// Accepts 0812..., 62812..., +62812..., 812... and returns +62812...
function normalizePhone(raw) {
    let digits = String(raw ?? '').replace(/[\s\-().]/g, '');
    if (!/^\+?\d+$/.test(digits)) throw new ValidationError('Nomor HP hanya boleh berisi angka');
    digits = digits.replace(/^\+/, '');
    if (digits.startsWith('62')) digits = digits.slice(2);
    else if (digits.startsWith('0')) digits = digits.slice(1);
    if (!/^8\d{7,12}$/.test(digits)) throw new ValidationError('Nomor HP Indonesia tidak valid (contoh: 081234567890)');
    return '+62' + digits;
}

function normalizeEmail(raw) {
    const email = String(raw ?? '').trim().toLowerCase();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ValidationError('Email tidak valid');
    return email;
}

function parseDate(value, name) {
    const ms = new Date(value).getTime();
    if (typeof value !== 'string' || Number.isNaN(ms)) throw new ValidationError(`${name} harus tanggal ISO 8601`);
    if (ms > Date.now() + 5 * 60 * 1000) throw new ValidationError(`${name} tidak boleh di masa depan`);
    return ms;
}

function upstreamMessage(data) {
    if (!data || typeof data !== 'object') return null;
    const first = Array.isArray(data.errors) ? data.errors[0] : null;
    const candidates = [
        first?.message_title && first?.message ? `${first.message_title}: ${first.message}` : null,
        first?.message, data.message, data.error_description,
        typeof data.error === 'string' ? data.error : null
    ];
    const msg = candidates.find((m) => typeof m === 'string' && m.trim());
    return msg ? msg.slice(0, 300) : null;
}

// Map any thrown error to a safe JSON response (no raw upstream payloads).
function sendError(res, e, context) {
    if (e.isValidation) {
        return res.status(400).json({ success: false, code: 'INVALID_INPUT', error: e.message });
    }
    if (e.httpStatus) {
        return res.status(e.httpStatus).json({ success: false, code: e.code, error: e.message });
    }
    const upstream = e.response?.status;
    if (upstream) {
        const status = (upstream === 401 || upstream === 403) ? 401 : (upstream === 429 ? 429 : (upstream < 500 ? 400 : 502));
        const message = upstreamMessage(e.response.data) || (status === 401 ? 'invalid token' : 'Request ke GoBiz gagal');
        console.warn(`[${context}] GoBiz ${upstream}: ${message}`);
        return res.status(status).json({ success: false, code: 'UPSTREAM_ERROR', upstream_status: upstream, error: message });
    }
    console.error(`[${context}]`, e.code || '', e.message);
    return res.status(502).json({ success: false, code: 'UPSTREAM_UNREACHABLE', error: 'Tidak dapat menghubungi GoBiz' });
}

function securityHeaders(req, res, next) {
    res.set({
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
        'Content-Security-Policy': [
            "default-src 'self'",
            "script-src 'self' 'unsafe-inline'",
            "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
            "font-src https://fonts.gstatic.com",
            "img-src 'self' data: blob:",
            "connect-src 'self'",
            "object-src 'none'",
            "base-uri 'none'",
            "form-action 'self'",
            "frame-ancestors 'none'"
        ].join('; ')
    });
    next();
}

function accessKeyGuard(accessKey) {
    if (!accessKey) return (req, res, next) => next();
    const expected = crypto.createHash('sha256').update(accessKey).digest();
    return (req, res, next) => {
        const given = req.get('x-access-key') || '';
        const digest = crypto.createHash('sha256').update(given).digest();
        if (given && crypto.timingSafeEqual(digest, expected)) return next();
        res.status(401).json({ success: false, code: 'ACCESS_KEY_REQUIRED', error: 'Access key salah atau belum diisi' });
    };
}

function createApp({
    sdk = new GoMerchant(),
    storage = new Storage(),
    store = new QrisStore(storage),
    accessKey = process.env.ACCESS_KEY,
    trustProxy = process.env.TRUST_PROXY
} = {}) {
    const app = express();
    const integration = storage ? new Integration({ storage, sdk, store }) : null;
    app.locals.integration = integration;

    app.disable('x-powered-by');
    if (trustProxy) app.set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy);
    app.set('json spaces', 2);
    app.set('view engine', 'ejs');
    app.set('views', path.join(__dirname, 'views'));

    app.use(securityHeaders);
    app.use(express.json({ limit: '32kb' }));
    app.use(express.urlencoded({ extended: false, limit: '32kb' }));
    app.use('/vendor', express.static(path.join(__dirname, 'public', 'vendor'), { maxAge: '30d', immutable: true }));

    app.get('/', (req, res) => res.render('index', { accessKeyEnabled: Boolean(accessKey) }));
    app.get('/docs', (req, res) => res.render('docs'));

    // ----- protected API surface -----
    const guard = accessKeyGuard(accessKey);
    const globalLimit = createLimiter({ windowMs: 60 * 1000, max: 120, keyFn: byIp('all') });
    const apiOnly = (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };
    app.use(['/auth', '/api'], apiOnly, globalLimit, guard);

    const otpIpLimit = createLimiter({ windowMs: 15 * 60 * 1000, max: 5, keyFn: byIp('otp') });
    const otpPhoneLimit = createLimiter({
        windowMs: 15 * 60 * 1000, max: 3,
        keyFn: (req) => {
            try {
                return req.body?.email ? 'otp-email:' + normalizeEmail(req.body.email) : 'otp-phone:' + normalizePhone(req.body?.phone);
            } catch { return null; }
        },
        message: 'OTP untuk nomor/email ini sudah diminta berkali-kali. Tunggu 15 menit.'
    });
    const verifyLimit = createLimiter({ windowMs: 15 * 60 * 1000, max: 10, keyFn: byIp('verify') });
    const refreshLimit = createLimiter({ windowMs: 15 * 60 * 1000, max: 30, keyFn: byIp('refresh') });
    const qrisLimit = createLimiter({ windowMs: 60 * 1000, max: 30, keyFn: byIp('qris') });

    app.post('/auth/otp', otpIpLimit, otpPhoneLimit, async (req, res) => {
        try {
            if (req.body?.email) {
                const email = normalizeEmail(req.body.email);
                const data = await sdk.requestEmailOtp(email);
                console.log(`[auth/otp] email OTP requested, next_state=${JSON.stringify(data?.data?.next_state || null)}`);
                return res.json({ success: true, data, email, channel: 'email' });
            }
            const phone = normalizePhone(req.body?.phone);
            // GoBiz web sends the national number (8xxx) plus country_code "62".
            const data = await sdk.requestOtp(phone.slice(3));
            console.log(`[auth/otp] phone OTP requested, next_state=${JSON.stringify(data?.data?.next_state || null)}`);
            res.json({ success: true, data, phone, channel: data?.data?.next_state?.state || 'sms' });
        } catch (e) { sendError(res, e, 'auth/otp'); }
    });

    app.post('/auth/verify', verifyLimit, async (req, res) => {
        try {
            const otp = requireString(req.body?.otp, 'otp', { max: 8, pattern: /^\d{4,8}$/ });
            const otpToken = requireString(req.body?.otp_token, 'otp_token');
            const data = await sdk.verifyOtp(otp, otpToken);
            res.json({ success: true, data });
        } catch (e) { sendError(res, e, 'auth/verify'); }
    });

    app.post('/auth/refresh/token', refreshLimit, async (req, res) => {
        try {
            const refreshToken = requireString(req.body?.refresh_token, 'refresh_token');
            const data = await sdk.refreshToken(refreshToken);
            integration?.syncAfterRefresh(refreshToken, data);
            res.json({ success: true, data });
        } catch (e) { sendError(res, e, 'auth/refresh'); }
    });

    app.post('/api/validate', async (req, res) => {
        try {
            const token = requireString(req.body?.token, 'token');
            const data = await sdk.getMe(token);
            res.json({ success: true, user: data.user });
        } catch (e) { sendError(res, e, 'api/validate'); }
    });

    app.post('/api/me', async (req, res) => {
        try {
            const token = requireString(req.body?.token, 'token');
            const data = await sdk.getMe(token);
            res.json({ success: true, data });
        } catch (e) { sendError(res, e, 'api/me'); }
    });

    async function createQris(input) {
        const baseAmount = parseAmount(input.amount);
        const { qr } = validateQris(input.static_qr);
        const uniqueCode = input.unique_code === true || input.unique_code === 'true' || input.unique_code === '1';
        const key = qrisKey(qr);
        const { amount, collision } = store.chooseAmount(key, baseAmount, uniqueCode);
        const data = await sdk.createDynamicQRIS(amount, qr);
        const session = store.create({ qrKey: key, amount, baseAmount });
        store.update(session, { qr_string: data.qr_string });
        const warning = collision
            ? 'Ada QRIS lain yang masih menunggu pembayaran dengan nominal sama. Aktifkan unique_code agar status tidak tertukar.'
            : null;
        return { data, session, warning };
    }

    // Legacy: returns PNG directly. Session info is in response headers.
    app.get('/api/qris/create', qrisLimit, async (req, res) => {
        try {
            const { data, session, warning } = await createQris(req.query);
            res.set({
                'Content-Type': 'image/png',
                'Content-Disposition': `inline; filename="QRIS-${Date.now()}.png"`,
                'Cache-Control': 'no-store',
                'X-QRIS-Id': session.id,
                'X-QRIS-Amount': String(session.amount),
                'X-QRIS-Created-At': session.created_at,
                'Access-Control-Expose-Headers': 'X-QRIS-Id, X-QRIS-Amount, X-QRIS-Created-At'
            });
            if (warning) res.set('X-QRIS-Warning', 'amount-collision');
            res.send(data.qr_buffer);
        } catch (e) { sendError(res, e, 'qris/create'); }
    });

    // JSON variant used by the dashboard.
    app.post('/api/qris/create', qrisLimit, async (req, res) => {
        try {
            const { data, session, warning } = await createQris(req.body || {});
            res.json({
                success: true,
                qris_id: session.id,
                amount: session.amount,
                base_amount: session.base_amount,
                created_at: session.created_at,
                qr_string: data.qr_string,
                qr_image: 'data:image/png;base64,' + data.qr_buffer.toString('base64'),
                warning
            });
        } catch (e) { sendError(res, e, 'qris/create'); }
    });

    app.post('/api/qris/status', async (req, res) => {
        try {
            const body = req.body || {};
            const token = requireString(body.token, 'token');

            let owner, amount, sinceMs, session = null;
            if (body.qris_id) {
                session = store.get(String(body.qris_id));
                if (!session) {
                    return res.status(404).json({ success: false, code: 'QRIS_NOT_FOUND', error: 'qris_id tidak dikenal atau sudah kedaluwarsa (server restart / lebih dari 2 jam)' });
                }
                owner = session.id; amount = session.amount; sinceMs = session.created_ms;
            } else {
                amount = parseAmount(body.amount);
                sinceMs = parseDate(body.created_at, 'created_at');
                if (Date.now() - sinceMs > 24 * 60 * 60 * 1000) throw new ValidationError('created_at lebih dari 24 jam yang lalu');
                owner = `legacy:${amount}:${sinceMs}`;
            }

            const me = await sdk.getMe(token);
            const merchantId = me?.user?.merchant_id;
            if (!merchantId) return res.status(400).json({ success: false, code: 'NO_MERCHANT', error: 'Akun ini tidak memiliki merchant_id' });

            if (session && session.status === 'PAID') {
                if (session.merchant_id !== merchantId) return res.status(403).json({ success: false, code: 'FORBIDDEN', error: 'QRIS milik merchant lain' });
                return res.json({ success: true, status: 'PAID', amount: session.amount, data: session.payment });
            }

            const since = new Date(sinceMs - CLOCK_GRACE_MS).toISOString();
            const logs = await sdk.getJournals(token, merchantId, since, { maxPages: 4 });
            const found = matchPayment(store, merchantId, logs.hits || [], amount, sinceMs, owner);

            if (found && session) {
                store.update(session, { status: 'PAID', merchant_id: merchantId, payment: found, paid_at: new Date().toISOString() });
            }
            res.json({ success: true, status: found ? 'PAID' : 'PENDING', amount, data: found || null });
        } catch (e) { sendError(res, e, 'qris/status'); }
    });

    app.post('/api/payouts', async (req, res) => {
        try {
            const token = requireString(req.body?.token, 'token');
            const data = await sdk.getPayouts(token);
            res.json({ success: true, data });
        } catch (e) { sendError(res, e, 'api/payouts'); }
    });

    app.post('/api/history', async (req, res) => {
        try {
            const token = requireString(req.body?.token, 'token');
            let startTime = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
            if (req.body?.startTime) startTime = new Date(parseDate(req.body.startTime, 'startTime')).toISOString();
            const user = await sdk.getMe(token);
            const data = await sdk.getJournals(token, user.user.merchant_id, startTime, { maxPages: 4 });
            res.json({ success: true, data });
        } catch (e) { sendError(res, e, 'api/history'); }
    });

    if (integration) mountIntegrationRoutes(app, { integration, sdk, store, sendError, requireString, parseAmount, qrisKey, ValidationError });

    app.use(['/auth', '/api', '/v1'], (req, res) => res.status(404).json({ success: false, code: 'NOT_FOUND', error: 'Endpoint tidak ditemukan' }));

    // Malformed JSON and other errors: never leak stack traces.
    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => {
        const status = err.status || err.statusCode || 500;
        if (status >= 500) console.error('[unhandled]', err);
        res.status(status).json({ success: false, code: 'BAD_REQUEST', error: status === 413 ? 'Body terlalu besar' : (status < 500 ? 'Request tidak valid' : 'Terjadi kesalahan server') });
    });

    return app;
}

const app = createApp();
module.exports = app;
module.exports.createApp = createApp;
module.exports.normalizePhone = normalizePhone;

if (require.main === module) {
    const PORT = Number(process.env.PORT) || 3015;
    const HOST = process.env.HOST || '127.0.0.1';
    app.locals.integration?.start();
    app.listen(PORT, HOST, () => {
        console.log(`GoMerch listening on http://${HOST}:${PORT}`);
        if (!process.env.ACCESS_KEY && HOST !== '127.0.0.1' && HOST !== 'localhost') {
            console.warn('WARNING: listening on a public interface without ACCESS_KEY. Anyone who can reach this port can use the API.');
        }
    });
}
