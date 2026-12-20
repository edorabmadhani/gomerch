'use strict';

const crypto = require('crypto');
const axios = require('axios');
const { validateQris, qrisInfo } = require('./qris');
const { CLOCK_GRACE_MS, matchPayment, paymentSummary } = require('./payments');

const FILE = 'integration.json';
const CHECK_THROTTLE_MS = 5000;
const WORKER_INTERVAL_MS = 10000;
const WEBHOOK_MAX_ATTEMPTS = 6;

class IntegrationError extends Error {
    constructor(status, code, message) {
        super(message);
        this.httpStatus = status;
        this.code = code;
    }
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function tokenPair(payload) {
    const src = payload?.data?.access_token ? payload.data : (payload?.data?.data?.access_token ? payload.data.data : payload);
    return { accessToken: src?.access_token || null, refreshToken: src?.refresh_token || null };
}

// Holds the merchant's integration settings: master QRIS, GoBiz tokens used
// for server-side payment checks, API keys and webhook. Secrets are encrypted
// at rest by Storage.
class Integration {
    constructor({ storage, sdk, store, logger = console }) {
        this.storage = storage;
        this.sdk = sdk;
        this.store = store;
        this.log = logger;
        this.config = storage.read(FILE, {}) || {};
        this.config.api_keys ||= [];
        this.refreshing = null;
        this.lastCheck = 0;
        this.checking = null;
        this.timer = null;
    }

    save() { this.storage.write(FILE, this.config); }

    // ---------- ownership ----------
    assertOwner(merchantId) {
        if (!merchantId) throw new IntegrationError(400, 'NO_MERCHANT', 'Akun ini tidak memiliki merchant_id');
        if (this.config.merchant_id && this.config.merchant_id !== merchantId) {
            throw new IntegrationError(403, 'FORBIDDEN', 'Integrasi server ini sudah terhubung ke merchant lain');
        }
    }

    summary() {
        const c = this.config;
        return {
            merchant_id: c.merchant_id || null,
            merchant_name: c.merchant_name || null,
            master_qris: c.master_qris || null,
            master_info: c.master_info || null,
            gobiz_connected: Boolean(c.gobiz?.refresh_token),
            gobiz_connected_at: c.gobiz?.connected_at || null,
            gobiz_last_error: c.gobiz?.last_error || null,
            api_keys: c.api_keys.map(({ id, label, prefix, created_at, last_used_at }) => ({ id, label, prefix, created_at, last_used_at })),
            webhook_url: c.webhook?.url || null,
            webhook_updated_at: c.webhook?.updated_at || null
        };
    }

    // ---------- master QRIS ----------
    setMasterQris(merchantId, merchantName, rawQr) {
        this.assertOwner(merchantId);
        const { qr } = validateQris(rawQr);
        const info = qrisInfo(qr);
        if (!info.is_static) {
            throw new IntegrationError(400, 'INVALID_INPUT', 'Yang di-upload adalah QRIS dinamis. Upload QRIS statis (master) dari stiker/aplikasi GoBiz.');
        }
        Object.assign(this.config, { merchant_id: merchantId, merchant_name: merchantName || this.config.merchant_name || null, master_qris: qr, master_info: info, master_updated_at: new Date().toISOString() });
        this.save();
        return info;
    }

    requireMaster() {
        if (!this.config.master_qris) throw new IntegrationError(409, 'NO_MASTER_QRIS', 'QRIS master belum di-upload di dashboard');
        return this.config.master_qris;
    }

    // ---------- GoBiz tokens ----------
    connect(merchantId, merchantName, accessToken, refreshToken) {
        this.assertOwner(merchantId);
        if (!refreshToken) throw new IntegrationError(400, 'INVALID_INPUT', 'refresh_token wajib untuk koneksi server');
        this.config.merchant_id = merchantId;
        if (merchantName) this.config.merchant_name = merchantName;
        this.config.gobiz = {
            access_token: this.storage.encrypt(accessToken),
            refresh_token: this.storage.encrypt(refreshToken),
            connected_at: new Date().toISOString(),
            last_error: null
        };
        this.save();
    }

    disconnect(merchantId) {
        this.assertOwner(merchantId);
        delete this.config.gobiz;
        this.save();
    }

    isConnected() { return Boolean(this.config.gobiz?.refresh_token); }

    // Dashboard refreshed a token pair through this server. If it was the pair
    // the server holds, keep the server copy in sync (GoBiz may rotate tokens).
    syncAfterRefresh(oldRefreshToken, payload) {
        if (!this.isConnected()) return;
        let stored;
        try { stored = this.storage.decrypt(this.config.gobiz.refresh_token); } catch { return; }
        if (stored !== oldRefreshToken) return;
        const pair = tokenPair(payload);
        if (!pair.accessToken) return;
        this.config.gobiz.access_token = this.storage.encrypt(pair.accessToken);
        if (pair.refreshToken) this.config.gobiz.refresh_token = this.storage.encrypt(pair.refreshToken);
        this.config.gobiz.last_error = null;
        this.save();
    }

    async refreshAccess() {
        if (this.refreshing) return this.refreshing;
        this.refreshing = (async () => {
            const refresh = this.storage.decrypt(this.config.gobiz?.refresh_token);
            if (!refresh) throw new IntegrationError(503, 'GOBIZ_NOT_CONNECTED', 'Server belum terhubung ke akun GoBiz');
            try {
                const pair = tokenPair(await this.sdk.refreshToken(refresh));
                if (!pair.accessToken) throw new Error('refresh response tanpa access_token');
                this.config.gobiz.access_token = this.storage.encrypt(pair.accessToken);
                if (pair.refreshToken) this.config.gobiz.refresh_token = this.storage.encrypt(pair.refreshToken);
                this.config.gobiz.last_error = null;
                this.save();
                return pair.accessToken;
            } catch (e) {
                const status = e.response?.status;
                this.config.gobiz.last_error = `${new Date().toISOString()} refresh gagal${status ? ' (HTTP ' + status + ')' : ''}`;
                this.save();
                throw new IntegrationError(503, 'GOBIZ_TOKEN_EXPIRED', 'Token GoBiz di server kedaluwarsa. Login ulang di dashboard lalu klik "Hubungkan server".');
            } finally {
                this.refreshing = null;
            }
        })();
        return this.refreshing;
    }

    // Run fn(accessToken); on 401 refresh once and retry.
    async withGobiz(fn) {
        if (!this.isConnected()) throw new IntegrationError(503, 'GOBIZ_NOT_CONNECTED', 'Server belum terhubung ke akun GoBiz. Klik "Hubungkan server" di dashboard.');
        let token = this.storage.decrypt(this.config.gobiz.access_token) || await this.refreshAccess();
        try {
            return await fn(token);
        } catch (e) {
            const s = e.response?.status;
            if (s !== 401 && s !== 403) throw e;
            token = await this.refreshAccess();
            return fn(token);
        }
    }

    // ---------- API keys ----------
    createApiKey(merchantId, label) {
        this.assertOwner(merchantId);
        const secret = crypto.randomBytes(24).toString('base64url');
        const key = `gm_live_${secret}`;
        const record = {
            id: crypto.randomUUID(),
            label: String(label || 'API key').slice(0, 60),
            prefix: key.slice(0, 12) + '…' + key.slice(-4),
            hash: sha256(key),
            created_at: new Date().toISOString(),
            last_used_at: null
        };
        this.config.api_keys.push(record);
        this.save();
        return { id: record.id, key, prefix: record.prefix };
    }

    revokeApiKey(merchantId, id) {
        this.assertOwner(merchantId);
        const before = this.config.api_keys.length;
        this.config.api_keys = this.config.api_keys.filter((k) => k.id !== id);
        if (this.config.api_keys.length === before) throw new IntegrationError(404, 'NOT_FOUND', 'API key tidak ditemukan');
        this.save();
    }

    verifyApiKey(key) {
        if (typeof key !== 'string' || !key.startsWith('gm_live_') || key.length > 200) return null;
        const h = Buffer.from(sha256(key), 'hex');
        const rec = this.config.api_keys.find((k) => crypto.timingSafeEqual(Buffer.from(k.hash, 'hex'), h));
        if (!rec) return null;
        const now = Date.now();
        if (!rec.last_used_at || now - new Date(rec.last_used_at).getTime() > 60000) {
            rec.last_used_at = new Date(now).toISOString();
            this.save();
        }
        return rec;
    }

    // ---------- webhook ----------
    setWebhook(merchantId, url) {
        this.assertOwner(merchantId);
        if (!url) {
            delete this.config.webhook;
            this.save();
            return null;
        }
        let parsed;
        try { parsed = new URL(url); } catch { throw new IntegrationError(400, 'INVALID_INPUT', 'URL webhook tidak valid'); }
        if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || url.length > 500) {
            throw new IntegrationError(400, 'INVALID_INPUT', 'URL webhook harus http(s) tanpa username/password');
        }
        const secret = 'whsec_' + crypto.randomBytes(24).toString('base64url');
        this.config.webhook = { url: parsed.toString(), secret: this.storage.encrypt(secret), updated_at: new Date().toISOString() };
        this.save();
        return secret;
    }

    async sendWebhook(event, data) {
        const wh = this.config.webhook;
        if (!wh?.url) return { delivered: false, error: 'webhook belum diatur' };
        const body = JSON.stringify({ event, created_at: new Date().toISOString(), data });
        const ts = Math.floor(Date.now() / 1000).toString();
        const sig = crypto.createHmac('sha256', this.storage.decrypt(wh.secret)).update(`${ts}.${body}`).digest('hex');
        try {
            const r = await axios.post(wh.url, body, {
                timeout: 10000,
                maxRedirects: 0,
                validateStatus: () => true,
                headers: {
                    'Content-Type': 'application/json',
                    'User-Agent': 'GoMerch-Webhook/1.0',
                    'X-GoMerch-Event': event,
                    'X-GoMerch-Timestamp': ts,
                    'X-GoMerch-Signature': `sha256=${sig}`
                }
            });
            const ok = r.status >= 200 && r.status < 300;
            return { delivered: ok, status: r.status, error: ok ? null : `HTTP ${r.status}` };
        } catch (e) {
            return { delivered: false, error: e.code || e.message };
        }
    }

    async deliverPaid(session) {
        const wh = session.webhook || { attempts: 0 };
        const result = await this.sendWebhook('qris.paid', this.publicSession(session));
        wh.attempts += 1;
        wh.last_attempt_at = new Date().toISOString();
        wh.last_status = result.status || null;
        wh.last_error = result.error;
        wh.delivered = result.delivered;
        wh.next_attempt_ms = result.delivered || wh.attempts >= WEBHOOK_MAX_ATTEMPTS ? null : Date.now() + 30000 * 2 ** (wh.attempts - 1);
        this.store.update(session, { webhook: wh });
    }

    // ---------- payment checks ----------
    publicSession(s, { includeImage = false, image = null } = {}) {
        const expired = s.status === 'PENDING' && Date.now() > new Date(s.expires_at).getTime();
        const out = {
            qris_id: s.id,
            reference_id: s.reference_id,
            status: expired ? 'EXPIRED' : s.status,
            amount: s.amount,
            base_amount: s.base_amount,
            unique_code: s.amount - s.base_amount,
            qr_string: s.qr_string || null,
            created_at: s.created_at,
            expires_at: s.expires_at,
            paid_at: s.paid_at,
            payment: s.payment
        };
        if (includeImage && image) out.qr_image = image;
        return out;
    }

    // Check all pending sessions of this merchant with one journal query.
    // Throttled so many status polls cost at most one GoBiz call per 5 s.
    async checkPending({ force = false } = {}) {
        if (this.checking) return this.checking;
        if (!force && Date.now() - this.lastCheck < CHECK_THROTTLE_MS) return;
        const merchantId = this.config.merchant_id;
        if (!merchantId || !this.isConnected()) return;
        const pending = this.store.list((s) => s.status === 'PENDING' && s.merchant_id === merchantId)
            .sort((a, b) => a.created_ms - b.created_ms);
        if (!pending.length) return;

        this.checking = (async () => {
            try {
                const since = new Date(pending[0].created_ms - CLOCK_GRACE_MS).toISOString();
                const logs = await this.withGobiz((t) => this.sdk.getJournals(t, merchantId, since, { maxPages: 4 }));
                for (const s of pending) {
                    const found = matchPayment(this.store, merchantId, logs.hits || [], s.amount, s.created_ms, s.id);
                    if (!found) continue;
                    this.store.update(s, { status: 'PAID', paid_at: new Date().toISOString(), payment: paymentSummary(found) });
                    this.log.log(`[integration] QRIS ${s.id} PAID (${s.amount})`);
                    if (s.source === 'api' && this.config.webhook?.url) this.store.update(s, { webhook: { attempts: 0, next_attempt_ms: Date.now() } });
                }
            } finally {
                this.lastCheck = Date.now();
                this.checking = null;
            }
        })();
        return this.checking;
    }

    async tick() {
        const now = Date.now();
        const merchantId = this.config.merchant_id;
        const active = this.store.list((s) => s.status === 'PENDING' && s.source === 'api' && s.merchant_id === merchantId &&
            now < new Date(s.expires_at).getTime() + 5 * 60 * 1000);
        if (active.length) {
            try { await this.checkPending(); } catch (e) { this.log.warn('[integration] check failed:', e.code || e.message); }
        }
        const due = this.store.list((s) => s.status === 'PAID' && s.webhook && !s.webhook.delivered && s.webhook.next_attempt_ms && s.webhook.next_attempt_ms <= now);
        for (const s of due) await this.deliverPaid(s);
    }

    start() {
        if (this.timer) return;
        this.timer = setInterval(() => { this.tick().catch((e) => this.log.error('[integration] tick', e.message)); }, WORKER_INTERVAL_MS);
        this.timer.unref?.();
    }

    stop() { clearInterval(this.timer); this.timer = null; }
}

module.exports = { Integration, IntegrationError, tokenPair };
