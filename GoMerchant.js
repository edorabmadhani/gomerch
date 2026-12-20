const axios = require('axios');
const { randomUUID } = require('crypto');
const QRCode = require('qrcode');
const { buildDynamicQris } = require('./lib/qris');

const JOURNAL_PAGE_SIZE = 50;

class GoMerchant {
    constructor() {
        this.baseUrl = 'https://api.gobiz.co.id';
        this.clientId = 'go-biz-web-new';
        this.appId = 'go-biz-web-dashboard';
        this.uniqueId = randomUUID();
        this.http = axios.create({ baseURL: this.baseUrl, timeout: 15000, maxRedirects: 0 });
    }

    headers(token = null) {
        const h = {
            'Accept': 'application/json, text/plain, */*',
            'Authentication-Type': 'go-id',
            'X-PhoneMake': 'Android 10',
            'X-PhoneModel': 'K',
            'x-DeviceOS': 'Web',
            'X-Platform': 'Web',
            'X-User-Type': 'merchant',
            'x-appId': this.appId,
            'x-uniqueid': this.uniqueId,
            'X-AppVersion': 'platform-v3.101.0-8918927d',
            'Gojek-Country-Code': 'ID',
            'Gojek-Timezone': 'Asia/Jakarta',
            'Content-Type': 'application/json',
            'User-Agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Mobile Safari/537.36'
        };
        if (token) h['Authorization'] = `Bearer ${token}`;
        return h;
    }

    async createDynamicQRIS(amount, staticQr) {
        const result = buildDynamicQris(staticQr, amount);
        const qrCodeBuffer = await QRCode.toBuffer(result, { errorCorrectionLevel: 'M', margin: 2, width: 512 });
        return {
            qr_buffer: qrCodeBuffer,
            qr_string: result,
            amount: Number(amount),
            created_at: new Date().toISOString()
        };
    }

    async requestOtp(phoneNumber) {
        const payload = {
            client_id: this.clientId,
            phone_number: phoneNumber,
            country_code: '62'
        };
        const response = await this.http.post('/goid/login/request', payload, { headers: this.headers() });
        return response.data;
    }

    // Same endpoint the GoBiz web dashboard uses for "login with email OTP".
    async requestEmailOtp(email) {
        const payload = { client_id: this.clientId, email };
        const response = await this.http.post('/goid/login/request', payload, { headers: this.headers() });
        return response.data;
    }

    async verifyOtp(otp, otpToken) {
        const payload = {
            client_id: this.clientId,
            data: { otp, otp_token: otpToken },
            grant_type: 'otp'
        };
        const response = await this.http.post('/goid/token', payload, { headers: this.headers() });
        return response.data;
    }

    async refreshToken(refreshToken) {
        const payload = {
            client_id: this.clientId,
            grant_type: 'refresh_token',
            data: { refresh_token: refreshToken }
        };
        const response = await this.http.post('/goid/token', payload, { headers: this.headers() });
        return response.data;
    }

    async getMe(accessToken) {
        const response = await this.http.get('/v1/users/me', { headers: this.headers(accessToken) });
        return response.data;
    }

    async getPayouts(accessToken) {
        const response = await this.http.get('/v1/merchants/payouts', {
            params: { page: 1, per: 50 },
            headers: this.headers(accessToken)
        });
        return response.data;
    }

    // Fetch settled journal entries. Follows pagination up to maxPages pages so
    // busy merchants do not lose entries past the first 50.
    async getJournals(accessToken, merchantId, startTime = null, { maxPages = 1 } = {}) {
        const dateTo = new Date().toISOString();
        const dateFrom = startTime || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
        let first = null;
        const hits = [];

        for (let page = 0; page < maxPages; page++) {
            const payload = {
                from: page * JOURNAL_PAGE_SIZE,
                size: JOURNAL_PAGE_SIZE,
                sort: { time: { order: 'desc' } },
                included_categories: { incoming: ['transaction_share', 'action'] },
                query: [{
                    clauses: [
                        { field: 'metadata.transaction.status', op: 'in', value: ['settlement', 'capture'] },
                        { field: 'metadata.transaction.transaction_time', op: 'gte', value: dateFrom },
                        { field: 'metadata.transaction.transaction_time', op: 'lte', value: dateTo },
                        { field: 'metadata.transaction.merchant_id', op: 'equal', value: merchantId }
                    ],
                    op: 'and'
                }]
            };
            const response = await this.http.post('/journals/search', payload, {
                headers: { ...this.headers(accessToken), 'accept': 'application/vnd.journal.v1+json' }
            });
            const data = response.data || {};
            if (!first) first = data;
            const pageHits = Array.isArray(data.hits) ? data.hits : [];
            hits.push(...pageHits);
            if (pageHits.length < JOURNAL_PAGE_SIZE) break;
        }

        return { ...(first || {}), hits };
    }
}

module.exports = GoMerchant;
