'use strict';

const QRCode = require('qrcode');
const { buildDynamicQris } = require('../lib/qris');
const { createLimiter, byIp } = require('../lib/rateLimit');

const REF_PATTERN = /^[A-Za-z0-9_.:\-]{1,64}$/;

module.exports = function mountIntegrationRoutes(app, { integration, sdk, store, sendError, requireString, parseAmount, qrisKey, ValidationError }) {

    // ================= Dashboard (GoBiz token in body) =================

    // Resolve the merchant behind the GoBiz token sent by the dashboard.
    async function merchantFrom(req) {
        const token = requireString(req.body?.token, 'token');
        const me = await sdk.getMe(token);
        const user = me?.user || {};
        integration.assertOwner(user.merchant_id);
        return { token, merchantId: user.merchant_id, merchantName: user.merchant_name || user.name || null };
    }

    const dash = (name, handler) => app.post(`/api/integration/${name}`, async (req, res) => {
        try {
            const ctx = await merchantFrom(req);
            const extra = await handler(req, ctx);
            res.json({ success: true, ...(extra || {}), integration: integration.summary() });
        } catch (e) { sendError(res, e, `integration/${name}`); }
    });

    dash('status', async () => ({}));

    dash('master-qris', async (req, ctx) => {
        const info = integration.setMasterQris(ctx.merchantId, ctx.merchantName, requireString(req.body?.static_qr, 'static_qr', { max: 512 }));
        return { master_info: info };
    });

    dash('connect', async (req, ctx) => {
        integration.connect(ctx.merchantId, ctx.merchantName, ctx.token, requireString(req.body?.refresh_token, 'refresh_token'));
        await integration.withGobiz((t) => sdk.getMe(t)); // proves stored tokens work
        return {};
    });

    dash('disconnect', async (req, ctx) => { integration.disconnect(ctx.merchantId); return {}; });

    dash('api-keys/create', async (req, ctx) => {
        const created = integration.createApiKey(ctx.merchantId, req.body?.label);
        return { api_key: created.key, api_key_id: created.id };
    });

    dash('api-keys/revoke', async (req, ctx) => {
        integration.revokeApiKey(ctx.merchantId, requireString(req.body?.id, 'id', { max: 64 }));
        return {};
    });

    dash('webhook', async (req, ctx) => {
        const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
        const secret = integration.setWebhook(ctx.merchantId, url || null);
        return secret ? { webhook_secret: secret } : {};
    });

    dash('webhook/test', async () => {
        const result = await integration.sendWebhook('webhook.test', { message: 'Tes webhook GoMerch', sent_at: new Date().toISOString() });
        return { result };
    });

    dash('qris/recent', async () => ({
        sessions: store.list((s) => s.source === 'api').sort((a, b) => b.created_ms - a.created_ms).slice(0, 20)
            .map((s) => ({ ...integration.publicSession(s), qr_string: undefined, webhook: s.webhook ? { delivered: s.webhook.delivered, attempts: s.webhook.attempts, last_error: s.webhook.last_error } : null }))
    }));

    // ================= Public API v1 (API key) =================

    const v1Limit = createLimiter({ windowMs: 60 * 1000, max: 120, keyFn: (req) => `v1:${req.apiKey?.id || req.ip}` });
    const v1FailLimit = createLimiter({ windowMs: 15 * 60 * 1000, max: 20, keyFn: byIp('v1-fail'), message: 'Terlalu banyak API key salah. Coba lagi nanti.' });

    function requireApiKey(req, res, next) {
        res.set('Cache-Control', 'no-store');
        const header = req.get('authorization') || '';
        const key = header.startsWith('Bearer ') ? header.slice(7).trim() : (req.get('x-api-key') || '');
        const rec = integration.verifyApiKey(key);
        if (!rec) {
            return v1FailLimit(req, res, () => res.status(401).json({ success: false, code: 'INVALID_API_KEY', error: 'API key tidak valid. Kirim header Authorization: Bearer gm_live_…' }));
        }
        req.apiKey = rec;
        next();
    }

    app.use('/v1', requireApiKey, v1Limit);

    app.get('/v1/merchant', (req, res) => {
        const c = integration.summary();
        res.json({
            success: true,
            merchant_name: c.master_info?.merchant_name || c.merchant_name,
            nmid: c.master_info?.nmid || null,
            city: c.master_info?.city || null,
            master_qris_ready: Boolean(c.master_qris),
            payment_check_ready: c.gobiz_connected,
            webhook_configured: Boolean(c.webhook_url)
        });
    });

    app.post('/v1/qris', async (req, res) => {
        try {
            const body = req.body || {};
            const master = integration.requireMaster();
            const baseAmount = parseAmount(body.amount);
            const uniqueCode = body.unique_code === undefined ? true : body.unique_code === true || body.unique_code === 'true';
            let referenceId = null;
            if (body.reference_id !== undefined && body.reference_id !== null && body.reference_id !== '') {
                referenceId = String(body.reference_id);
                if (!REF_PATTERN.test(referenceId)) throw new ValidationError('reference_id maks 64 karakter: huruf, angka, _ . : -');
            }
            let expiresMin = 30;
            if (body.expires_in_minutes !== undefined) {
                expiresMin = Number(body.expires_in_minutes);
                if (!Number.isInteger(expiresMin) || expiresMin < 1 || expiresMin > 1440) throw new ValidationError('expires_in_minutes harus 1–1440');
            }

            // Idempotent on reference_id: same order returns the same QRIS.
            if (referenceId) {
                const existing = store.list((s) => s.source === 'api' && s.reference_id === referenceId)[0];
                if (existing) {
                    if (existing.base_amount !== baseAmount) {
                        return res.status(409).json({ success: false, code: 'REFERENCE_CONFLICT', error: 'reference_id sudah dipakai dengan nominal berbeda' });
                    }
                    const image = await QRCode.toDataURL(existing.qr_string, { errorCorrectionLevel: 'M', margin: 2, width: 512 });
                    return res.json({ success: true, idempotent: true, ...integration.publicSession(existing, { includeImage: true, image }) });
                }
            }

            const key = qrisKey(master);
            const { amount, collision } = store.chooseAmount(key, baseAmount, uniqueCode);
            const qrString = buildDynamicQris(master, amount);
            const session = store.create({
                qrKey: key, amount, baseAmount, source: 'api', referenceId,
                merchantId: integration.config.merchant_id, expiresInMs: expiresMin * 60 * 1000
            });
            store.update(session, { qr_string: qrString });
            const image = await QRCode.toDataURL(qrString, { errorCorrectionLevel: 'M', margin: 2, width: 512 });
            res.status(201).json({
                success: true,
                ...integration.publicSession(session, { includeImage: true, image }),
                warning: collision ? 'Ada QRIS lain menunggu dengan nominal sama; status bisa tertukar. Pakai unique_code=true.' : null
            });
        } catch (e) { sendError(res, e, 'v1/qris'); }
    });

    async function statusOf(session) {
        if (session.status === 'PENDING' && integration.isConnected()) {
            try { await integration.checkPending(); } catch (e) {
                if (e.httpStatus) throw e;
                console.warn('[v1] payment check failed:', e.code || e.message);
            }
        }
        return integration.publicSession(session);
    }

    app.get('/v1/qris/:id', async (req, res) => {
        try {
            const s = store.get(String(req.params.id));
            if (!s || s.source !== 'api') return res.status(404).json({ success: false, code: 'QRIS_NOT_FOUND', error: 'QRIS tidak ditemukan' });
            res.json({ success: true, ...(await statusOf(s)) });
        } catch (e) { sendError(res, e, 'v1/qris/:id'); }
    });

    app.get('/v1/qris', async (req, res) => {
        try {
            const ref = String(req.query.reference_id || '');
            if (!REF_PATTERN.test(ref)) throw new ValidationError('Query reference_id wajib diisi');
            const s = store.list((x) => x.source === 'api' && x.reference_id === ref)[0];
            if (!s) return res.status(404).json({ success: false, code: 'QRIS_NOT_FOUND', error: 'QRIS tidak ditemukan' });
            res.json({ success: true, ...(await statusOf(s)) });
        } catch (e) { sendError(res, e, 'v1/qris'); }
    });
};
