'use strict';

// QRIS (EMVCo MPM) helpers: parse, validate and convert a static QRIS into a
// dynamic one with a fixed amount (tag 54).

const MAX_AMOUNT = 9999999999; // 10 digits, well inside the 13-char EMV limit

class QrisError extends Error {
    constructor(message) {
        super(message);
        this.name = 'QrisError';
        this.isValidation = true;
    }
}

function crc16(str) {
    let crc = 0xFFFF;
    for (const byte of Buffer.from(str, 'utf8')) {
        crc ^= byte << 8;
        for (let i = 0; i < 8; i++) {
            crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
            crc &= 0xFFFF;
        }
    }
    return crc.toString(16).toUpperCase().padStart(4, '0');
}

function parseTLV(payload) {
    const tags = [];
    let i = 0;
    while (i < payload.length) {
        const tag = payload.substr(i, 2);
        const lenStr = payload.substr(i + 2, 2);
        if (!/^\d{2}$/.test(tag) || !/^\d{2}$/.test(lenStr)) {
            throw new QrisError(`Struktur QRIS rusak di posisi ${i}`);
        }
        const len = parseInt(lenStr, 10);
        const value = payload.substr(i + 4, len);
        if (value.length !== len) {
            throw new QrisError(`Panjang tag ${tag} tidak sesuai (QRIS terpotong?)`);
        }
        tags.push({ tag, value });
        i += 4 + len;
    }
    return tags;
}

function encodeTLV(tags) {
    return tags.map(({ tag, value }) => tag + String(value.length).padStart(2, '0') + value).join('');
}

function parseAmount(amount) {
    const str = String(amount ?? '').trim();
    if (!/^\d+$/.test(str)) {
        throw new QrisError('amount wajib bilangan bulat positif (tanpa titik/koma/desimal)');
    }
    const value = Number(str);
    if (!Number.isSafeInteger(value) || value < 1 || value > MAX_AMOUNT) {
        throw new QrisError(`amount harus antara 1 dan ${MAX_AMOUNT}`);
    }
    return value;
}

// Returns the parsed tags of a valid QRIS string, or throws QrisError.
function validateQris(raw) {
    if (typeof raw !== 'string') throw new QrisError('static_qr wajib berupa string');
    const qr = raw.trim();
    if (qr.length < 30 || qr.length > 512) throw new QrisError('Panjang static_qr tidak wajar');
    if (!/^[\x20-\x7E]+$/.test(qr)) throw new QrisError('static_qr mengandung karakter tidak valid');
    if (!qr.startsWith('000201')) throw new QrisError('static_qr bukan QRIS (harus diawali 000201)');

    const tags = parseTLV(qr);
    const last = tags[tags.length - 1];
    if (!last || last.tag !== '63' || last.value.length !== 4) {
        throw new QrisError('static_qr tidak memiliki CRC (tag 63) di akhir');
    }
    const expected = crc16(qr.slice(0, -4));
    if (expected !== last.value.toUpperCase()) {
        throw new QrisError('CRC static_qr tidak cocok (string rusak atau terpotong)');
    }

    const get = (t) => tags.find((x) => x.tag === t)?.value;
    if (get('53') !== '360') throw new QrisError('Mata uang QRIS bukan IDR (tag 53 harus 360)');
    if (get('58') !== 'ID') throw new QrisError('Kode negara QRIS bukan ID (tag 58)');
    if (!get('59')) throw new QrisError('Nama merchant (tag 59) tidak ada');
    return { qr, tags };
}

// Build a dynamic QRIS string carrying the given amount.
function buildDynamicQris(staticQr, amount) {
    const value = parseAmount(amount);
    const { tags } = validateQris(staticQr);

    const body = tags.filter((t) => t.tag !== '54' && t.tag !== '63');
    const poi = body.find((t) => t.tag === '01');
    if (poi) poi.value = '12';
    else body.splice(1, 0, { tag: '01', value: '12' });

    const amountTag = { tag: '54', value: String(value) };
    const insertAt = body.findIndex((t) => Number(t.tag) > 54);
    if (insertAt === -1) body.push(amountTag);
    else body.splice(insertAt, 0, amountTag);

    const withoutCrc = encodeTLV(body) + '6304';
    return withoutCrc + crc16(withoutCrc);
}

// Stable key for "the same merchant QR", ignoring amount/CRC.
function qrisKey(staticQr) {
    const { tags } = validateQris(staticQr);
    return encodeTLV(tags.filter((t) => !['01', '54', '63'].includes(t.tag)));
}

// Human-readable merchant info from a QRIS (name, city, NMID, acquirer).
function qrisInfo(staticQr) {
    const { tags } = validateQris(staticQr);
    const get = (t) => tags.find((x) => x.tag === t)?.value || null;
    const sub = (t, s) => {
        const v = get(t);
        if (!v) return null;
        try { return parseTLV(v).find((x) => x.tag === s)?.value || null; } catch { return null; }
    };
    return {
        merchant_name: get('59'),
        city: get('60'),
        postal_code: get('61'),
        mcc: get('52'),
        nmid: sub('51', '02'),
        acquirer: sub('26', '00') || sub('51', '00'),
        is_static: get('01') === '11'
    };
}

module.exports = { qrisInfo, crc16, parseTLV, validateQris, buildDynamicQris, parseAmount, qrisKey, QrisError, MAX_AMOUNT };
