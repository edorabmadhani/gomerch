const test = require('node:test');
const assert = require('node:assert');
const { crc16, buildDynamicQris, validateQris, parseTLV, parseAmount } = require('../lib/qris');

// Build a syntactically valid static QRIS with a correct CRC.
function makeStatic(body = '00020101021126570011ID.DANA.WWW011893600915000000000102090000000010303UMI51440014ID.CO.QRIS.WWW0215ID10200000000000303UMI5204581253033605802ID5904TEST6007JAKARTA61051234562070703A01') {
    const s = body + '6304';
    return s + crc16(s);
}

test('crc16 matches CCITT-FALSE reference vector', () => {
    assert.strictEqual(crc16('123456789'), '29B1');
});

test('dynamic QRIS has tag 01=12, tag 54 before 58, valid CRC', () => {
    const out = buildDynamicQris(makeStatic(), 15000);
    const tags = parseTLV(out);
    assert.strictEqual(tags.find((t) => t.tag === '01').value, '12');
    assert.strictEqual(tags.find((t) => t.tag === '54').value, '15000');
    const order = tags.map((t) => t.tag);
    assert.ok(order.indexOf('54') < order.indexOf('58'));
    assert.ok(order.indexOf('54') > order.indexOf('53'));
    assert.doesNotThrow(() => validateQris(out));
});

test('replaces existing amount instead of duplicating it', () => {
    const once = buildDynamicQris(makeStatic(), 1000);
    const twice = buildDynamicQris(once, 2500);
    const amounts = parseTLV(twice).filter((t) => t.tag === '54');
    assert.deepStrictEqual(amounts.map((t) => t.value), ['2500']);
});

test('rejects invalid amounts', () => {
    for (const bad of ['abc', '-5', '0', '10.5', '1e5', '', null, '99999999999']) {
        assert.throws(() => parseAmount(bad), /amount/, `should reject ${bad}`);
    }
    assert.strictEqual(parseAmount('  250 '), 250);
});

test('rejects broken static QR', () => {
    const good = makeStatic();
    assert.throws(() => validateQris(good.slice(0, -1) + (good.endsWith('0') ? '1' : '0')), /CRC/);
    assert.throws(() => validateQris(good.slice(0, 60)), /QRIS|tag|CRC/);
    assert.throws(() => validateQris('hello world this is not a qris string at all'), /000201/);
    assert.throws(() => validateQris(makeStatic('000201010211520458125303840' + '5802ID5904TEST6007JAKARTA')), /IDR/);
});
