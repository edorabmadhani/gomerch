const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gomerch-int-'));

const test = require('node:test');
const assert = require('node:assert');
const { createApp } = require('../app');
const { Storage } = require('../lib/storage');
const { QrisStore } = require('../lib/qrisStore');
const { crc16, parseTLV } = require('../lib/qris');

const tlv = (pairs) => pairs.map(([t, v]) => t + String(v.length).padStart(2, '0') + v).join('');
const MASTER = (() => {
    const s = tlv([
        ['00', '01'], ['01', '11'],
        ['26', tlv([['00', 'COM.GO-JEK.WWW'], ['01', '936009143987654321'], ['02', 'G987654321'], ['03', 'UMI']])],
        ['51', tlv([['00', 'ID.CO.QRIS.WWW'], ['02', 'ID1020000000001'], ['03', 'UMI']])],
        ['52', '8999'], ['53', '360'], ['58', 'ID'], ['59', 'Toko Contoh'], ['60', 'JAKARTA'], ['61', '10110'], ['62', '0703A01']
    ]) + '6304';
    return s + crc16(s);
})();

function setup(overrides = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gomerch-int-'));
    const storage = new Storage(dir);
    const state = { journals: [], accessValid: 'acc1', refreshCalls: 0 };
    const sdk = {
        createDynamicQRIS: async () => { throw new Error('unused'); },
        getMe: async (t) => {
            if (t === 'other') return { user: { merchant_id: 'M2' } };
            if (t !== state.accessValid && t !== 'dash') throw Object.assign(new Error('401'), { response: { status: 401, data: { errors: [{ message: 'invalid token' }] } } });
            return { user: { merchant_id: 'M1', merchant_name: 'Toko Contoh' } };
        },
        refreshToken: async () => { state.refreshCalls++; state.accessValid = 'acc2'; return { access_token: 'acc2', refresh_token: 'ref2' }; },
        getJournals: async (t) => {
            if (t !== state.accessValid) throw Object.assign(new Error('401'), { response: { status: 401 } });
            return { hits: state.journals };
        },
        ...overrides
    };
    const app = createApp({ sdk, storage, store: new QrisStore(storage), accessKey: '' });
    return { app, sdk, state, storage, dir, integration: app.locals.integration };
}

async function withServer(app, fn) {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    try { await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}

const call = async (base, method, p, body, headers = {}) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
};

async function bootstrap(base) {
    let r = await call(base, 'POST', '/api/integration/master-qris', { token: 'dash', static_qr: MASTER });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    r = await call(base, 'POST', '/api/integration/connect', { token: 'dash', refresh_token: 'ref1' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    r = await call(base, 'POST', '/api/integration/api-keys/create', { token: 'dash', label: 'toko' });
    return r.body.api_key;
}

test('master QRIS upload extracts merchant info and rejects dynamic QRIS', async () => {
    const { app } = setup();
    await withServer(app, async (base) => {
        const r = await call(base, 'POST', '/api/integration/master-qris', { token: 'dash', static_qr: MASTER });
        assert.strictEqual(r.body.master_info.merchant_name, 'Toko Contoh');
        assert.strictEqual(r.body.master_info.nmid, 'ID1020000000001');
        assert.strictEqual(r.body.integration.master_qris, MASTER);
        const dyn = require('../lib/qris').buildDynamicQris(MASTER, 1000);
        const bad = await call(base, 'POST', '/api/integration/master-qris', { token: 'dash', static_qr: dyn });
        assert.strictEqual(bad.status, 400);
    });
});

test('another merchant cannot take over the integration', async () => {
    const { app } = setup();
    await withServer(app, async (base) => {
        await call(base, 'POST', '/api/integration/master-qris', { token: 'dash', static_qr: MASTER });
        const r = await call(base, 'POST', '/api/integration/master-qris', { token: 'other', static_qr: MASTER });
        assert.strictEqual(r.status, 403);
    });
});

test('secrets are encrypted at rest and API key stored only as hash', async () => {
    const { app, dir } = setup();
    await withServer(app, async (base) => {
        const key = await bootstrap(base);
        const raw = fs.readFileSync(path.join(dir, 'integration.json'), 'utf8');
        assert.ok(!raw.includes('ref1') && !raw.includes(key), 'no plaintext secrets on disk');
        assert.strictEqual(fs.statSync(path.join(dir, 'integration.json')).mode & 0o077, 0, 'file not readable by others');
    });
});

test('v1 API: auth, create with unique code, idempotent reference, status PAID after payment', async () => {
    const { app, state } = setup();
    await withServer(app, async (base) => {
        const key = await bootstrap(base);
        const auth = { Authorization: `Bearer ${key}` };

        assert.strictEqual((await call(base, 'GET', '/v1/merchant')).status, 401);
        assert.strictEqual((await call(base, 'GET', '/v1/merchant', null, { Authorization: 'Bearer gm_live_wrong' })).status, 401);
        const m = await call(base, 'GET', '/v1/merchant', null, auth);
        assert.strictEqual(m.body.nmid, 'ID1020000000001');

        const c = await call(base, 'POST', '/v1/qris', { amount: 50000, reference_id: 'INV-001' }, auth);
        assert.strictEqual(c.status, 201, JSON.stringify(c.body));
        assert.ok(c.body.amount > 50000 && c.body.amount < 50100, 'unique code on by default');
        assert.ok(c.body.qr_image.startsWith('data:image/png;base64,'));
        assert.strictEqual(parseTLV(c.body.qr_string).find((t) => t.tag === '54').value, String(c.body.amount));

        const again = await call(base, 'POST', '/v1/qris', { amount: 50000, reference_id: 'INV-001' }, auth);
        assert.strictEqual(again.body.qris_id, c.body.qris_id);
        assert.strictEqual((await call(base, 'POST', '/v1/qris', { amount: 70000, reference_id: 'INV-001' }, auth)).status, 409);

        let s = await call(base, 'GET', `/v1/qris/${c.body.qris_id}`, null, auth);
        assert.strictEqual(s.body.status, 'PENDING');

        state.journals = [{ reference_id: 'TX9', amount: c.body.amount * 100, time: new Date(Date.now() + 1000).toISOString(), metadata: { transaction: { payment_type: 'qris' } } }];
        await app.locals.integration.checkPending({ force: true });
        s = await call(base, 'GET', '/v1/qris?reference_id=INV-001', null, auth);
        assert.strictEqual(s.body.status, 'PAID');
        assert.strictEqual(s.body.payment.reference_id, 'TX9');
    });
});

test('server refreshes expired GoBiz token automatically', async () => {
    const { app, state } = setup();
    await withServer(app, async (base) => {
        const key = await bootstrap(base);
        await call(base, 'POST', '/v1/qris', { amount: 1000 }, { Authorization: `Bearer ${key}` });
        state.accessValid = 'expired-now';
        state.refreshCalls = 0;
        const fresh = { ...state };
        app.locals.integration.sdk.refreshToken = async () => { state.refreshCalls++; state.accessValid = 'acc3'; return { access_token: 'acc3', refresh_token: 'ref3' }; };
        await app.locals.integration.checkPending({ force: true });
        assert.strictEqual(state.refreshCalls, 1);
        assert.ok(fresh);
    });
});

test('webhook is signed and delivered when payment found', async () => {
    const received = [];
    const hook = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => body += c);
        req.on('end', () => { received.push({ headers: req.headers, body }); res.end('ok'); });
    }).listen(0, '127.0.0.1');
    await new Promise((r) => hook.once('listening', r));
    const { app, state } = setup();
    try {
        await withServer(app, async (base) => {
            const key = await bootstrap(base);
            const w = await call(base, 'POST', '/api/integration/webhook', { token: 'dash', url: `http://127.0.0.1:${hook.address().port}/hook` });
            const secret = w.body.webhook_secret;
            assert.ok(secret.startsWith('whsec_'));
            const c = await call(base, 'POST', '/v1/qris', { amount: 25000, reference_id: 'ORD-7' }, { Authorization: `Bearer ${key}` });
            state.journals = [{ reference_id: 'TX1', amount: c.body.amount * 100, time: new Date(Date.now() + 500).toISOString() }];
            await app.locals.integration.checkPending({ force: true });
            await app.locals.integration.tick();
            assert.strictEqual(received.length, 1);
            const { headers, body } = received[0];
            const expected = crypto.createHmac('sha256', secret).update(`${headers['x-gomerch-timestamp']}.${body}`).digest('hex');
            assert.strictEqual(headers['x-gomerch-signature'], `sha256=${expected}`);
            const payload = JSON.parse(body);
            assert.strictEqual(payload.event, 'qris.paid');
            assert.strictEqual(payload.data.reference_id, 'ORD-7');
            assert.strictEqual(payload.data.status, 'PAID');
        });
    } finally { hook.close(); }
});

test('sessions survive restart (persisted to disk)', async () => {
    const { app, storage } = setup();
    let id;
    await withServer(app, async (base) => {
        const key = await bootstrap(base);
        id = (await call(base, 'POST', '/v1/qris', { amount: 1234 }, { Authorization: `Bearer ${key}` })).body.qris_id;
    });
    await new Promise((r) => setTimeout(r, 300));
    const reloaded = new QrisStore(storage);
    assert.ok(reloaded.get(id));
});
