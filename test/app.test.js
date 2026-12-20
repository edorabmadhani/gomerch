const os = require('os');
const fs = require('fs');
const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gomerch-test-'));
const test = require('node:test');
const assert = require('node:assert');
const { createApp, normalizePhone } = require('../app');
const { QrisStore } = require('../lib/qrisStore');
const { crc16 } = require('../lib/qris');

const STATIC = (() => {
    const s = '00020101021126570011ID.DANA.WWW011893600915000000000102090000000010303UMI51440014ID.CO.QRIS.WWW0215ID10200000000000303UMI5204581253033605802ID5904TEST6007JAKARTA61051234562070703A016304';
    return s + crc16(s);
})();

function fakeSdk(overrides = {}) {
    const GoMerchant = require('../GoMerchant');
    const real = new GoMerchant();
    return {
        createDynamicQRIS: real.createDynamicQRIS.bind(real),
        requestOtp: async () => ({ data: { otp_token: 'tok' } }),
        verifyOtp: async () => ({ access_token: 'a', refresh_token: 'r' }),
        refreshToken: async () => ({ access_token: 'a2' }),
        getMe: async () => ({ user: { merchant_id: 'M1' } }),
        getPayouts: async () => ({ payouts: [] }),
        getJournals: async () => ({ hits: [] }),
        ...overrides
    };
}

async function withServer(app, fn) {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try { await fn(base); } finally { server.close(); }
}

const post = (base, path, body, headers = {}) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body)
});

test('normalizePhone accepts common formats', () => {
    for (const p of ['081234567890', '6281234567890', '+6281234567890', '81234567890', '0812-3456-7890']) {
        assert.strictEqual(normalizePhone(p), '+6281234567890');
    }
    assert.throws(() => normalizePhone('12345'));
    assert.throws(() => normalizePhone('08abc'));
});

test('one payment marks only one of two same-amount QRIS as PAID', async () => {
    let paidAt;
    const sdk = fakeSdk({
        getJournals: async () => ({ hits: [{ reference_id: 'REF1', amount: 1000000, time: paidAt }] })
    });
    const app = createApp({ sdk, store: new QrisStore(), accessKey: '' });
    await withServer(app, async (base) => {
        const a = await (await post(base, '/api/qris/create', { amount: 10000, static_qr: STATIC })).json();
        const b = await (await post(base, '/api/qris/create', { amount: 10000, static_qr: STATIC })).json();
        assert.ok(a.success && b.success);
        assert.ok(b.warning, 'second QRIS with same amount must carry a warning');
        paidAt = new Date(Date.now() + 1000).toISOString();

        const sa = await (await post(base, '/api/qris/status', { token: 't', qris_id: a.qris_id })).json();
        const sb = await (await post(base, '/api/qris/status', { token: 't', qris_id: b.qris_id })).json();
        assert.strictEqual(sa.status, 'PAID');
        assert.strictEqual(sb.status, 'PENDING');
        const again = await (await post(base, '/api/qris/status', { token: 't', qris_id: a.qris_id })).json();
        assert.strictEqual(again.status, 'PAID');
    });
});

test('payment made before QRIS creation is not matched', async () => {
    const sdk = fakeSdk({
        getJournals: async () => ({ hits: [{ reference_id: 'OLD', amount: 500000, time: new Date(Date.now() - 10 * 60 * 1000).toISOString() }] })
    });
    await withServer(createApp({ sdk, store: new QrisStore(), accessKey: '' }), async (base) => {
        const q = await (await post(base, '/api/qris/create', { amount: 5000, static_qr: STATIC })).json();
        const s = await (await post(base, '/api/qris/status', { token: 't', qris_id: q.qris_id })).json();
        assert.strictEqual(s.status, 'PENDING');
    });
});

test('unique_code produces distinct amounts', async () => {
    await withServer(createApp({ sdk: fakeSdk(), store: new QrisStore(), accessKey: '' }), async (base) => {
        const amounts = new Set();
        for (let i = 0; i < 10; i++) {
            const r = await (await post(base, '/api/qris/create', { amount: 20000, static_qr: STATIC, unique_code: true })).json();
            assert.ok(r.amount > 20000 && r.amount < 20100);
            amounts.add(r.amount);
        }
        assert.strictEqual(amounts.size, 10);
    });
});

test('invalid input returns 400 with clear message', async () => {
    await withServer(createApp({ sdk: fakeSdk(), store: new QrisStore(), accessKey: '' }), async (base) => {
        let r = await fetch(`${base}/api/qris/create?amount=abc&static_qr=${encodeURIComponent(STATIC)}`);
        assert.strictEqual(r.status, 400);
        r = await post(base, '/api/qris/create', { amount: 1000, static_qr: STATIC.slice(0, -1) + 'X' });
        assert.strictEqual(r.status, 400);
        r = await post(base, '/api/me', {});
        assert.strictEqual(r.status, 400);
        r = await fetch(base + '/api/me', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' });
        assert.strictEqual(r.status, 400);
        const body = await r.json();
        assert.ok(!JSON.stringify(body).includes('at '), 'no stack trace');
    });
});

test('upstream errors are sanitized and 401 is mapped', async () => {
    const err = Object.assign(new Error('x'), { response: { status: 401, data: { errors: [{ message: 'invalid token' }], secret: 'leak' } } });
    const sdk = fakeSdk({ getMe: async () => { throw err; } });
    await withServer(createApp({ sdk, store: new QrisStore(), accessKey: '' }), async (base) => {
        const r = await post(base, '/api/me', { token: 't' });
        assert.strictEqual(r.status, 401);
        const text = await r.text();
        assert.ok(!text.includes('leak'));
        assert.ok(text.includes('invalid token'));
    });
});

test('OTP is rate limited per phone', async () => {
    await withServer(createApp({ sdk: fakeSdk(), store: new QrisStore(), accessKey: '' }), async (base) => {
        const codes = [];
        for (let i = 0; i < 4; i++) codes.push((await post(base, '/auth/otp', { phone: '081234567890' })).status);
        assert.deepStrictEqual(codes, [200, 200, 200, 429]);
    });
});

test('access key guard protects API but not pages', async () => {
    await withServer(createApp({ sdk: fakeSdk(), store: new QrisStore(), accessKey: 's3cret' }), async (base) => {
        assert.strictEqual((await post(base, '/api/me', { token: 't' })).status, 401);
        assert.strictEqual((await post(base, '/api/me', { token: 't' }, { 'X-Access-Key': 'wrong' })).status, 401);
        assert.strictEqual((await post(base, '/api/me', { token: 't' }, { 'X-Access-Key': 's3cret' })).status, 200);
        assert.strictEqual((await fetch(base + '/')).status, 200);
    });
});

test('security headers present', async () => {
    await withServer(createApp({ sdk: fakeSdk(), store: new QrisStore(), accessKey: '' }), async (base) => {
        const r = await fetch(base + '/');
        assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
        assert.strictEqual(r.headers.get('x-content-type-options'), 'nosniff');
        assert.strictEqual(r.headers.get('x-powered-by'), null);
        const v = await fetch(base + '/vendor/lucide-0.460.0.min.js');
        assert.strictEqual(v.status, 200);
    });
});

test('OTP request sends national phone number and supports email', async () => {
    const calls = [];
    const sdk = fakeSdk({
        requestOtp: async (p) => { calls.push(['phone', p]); return { data: { otp_token: 't', next_state: { state: 'sms' } } }; },
        requestEmailOtp: async (e) => { calls.push(['email', e]); return { data: { otp_token: 't' } }; }
    });
    await withServer(createApp({ sdk, store: new QrisStore(), accessKey: '' }), async (base) => {
        const r1 = await (await post(base, '/auth/otp', { phone: '081234567890' })).json();
        assert.strictEqual(r1.channel, 'sms');
        const r2 = await (await post(base, '/auth/otp', { email: ' Owner@Toko.ID ' })).json();
        assert.strictEqual(r2.channel, 'email');
        assert.strictEqual((await post(base, '/auth/otp', { email: 'bukan-email' })).status, 400);
    });
    assert.deepStrictEqual(calls, [['phone', '81234567890'], ['email', 'owner@toko.id']]);
});
