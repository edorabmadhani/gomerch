# GoMerch

Self-hosted QRIS payment helper for **GoBiz (GoPay Merchant)** accounts. Log in with your GoBiz account, turn your static QRIS into dynamic QRIS with a fixed amount, and detect payments automatically. Your own shop or app can use the same features through a small REST API with API keys and signed webhooks.

> [!WARNING]
> GoMerch talks to the same private endpoints (`api.gobiz.co.id`) that the GoBiz web dashboard uses. It is **not** an official GoTo/Gojek API, it is not affiliated with or endorsed by GoTo, and it can stop working whenever GoBiz changes something. Use it with your own merchant account only, at your own risk, and check that your use complies with GoBiz terms.

## Features

- **GoBiz login** with OTP over phone or email, plus token refresh.
- **Dynamic QRIS** built from your static QRIS: sets the amount (tag 54) and recalculates the CRC. Returned as a PNG or as JSON with a base64 image.
- **Unique code** option: adds a few rupiah to the amount so two pending QRIS with the same price never get mixed up.
- **Payment detection** by matching the amount against your GoBiz transaction journal. Each payment can be claimed only once.
- **Merchant dashboard** (`/`) for login, QRIS, transactions, payouts and integration settings.
- **Integration API v1** for your own systems:
  - API keys (`gm_live_…`) that you create and revoke in the dashboard;
  - idempotent QRIS creation per `reference_id`, with an expiry time;
  - a background worker that checks pending QRIS every 10 seconds;
  - `qris.paid` webhooks signed with HMAC-SHA256, retried up to 6 times with backoff.
- **Built-in API docs** at `/docs`.
- **Security**:
  - secrets are encrypted at rest with AES-256-GCM;
  - rate limits on OTP, verify, refresh, QRIS and API-key failures;
  - optional access key for the dashboard API;
  - security headers and 32 KB body limit.

## Requirements

- Node.js 18 or newer
- A GoBiz merchant account with a static QRIS (GoPay / QRIS merchant)

## Quick start

```bash
git clone https://github.com/edorabmadhani/gomerch.git
cd gomerch
npm install
npm start
```

Open http://127.0.0.1:3015 in your browser, log in with your GoBiz account, and paste your static QRIS string.

Run the tests:

```bash
npm test
```

## Configuration

Settings are read from environment variables. The app does not load a `.env` file by itself. Use `node --env-file=.env app.js` (Node 20.6+) or set the variables in your process manager.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3015` | HTTP port |
| `HOST` | `127.0.0.1` | Bind address. Use `0.0.0.0` only together with `ACCESS_KEY` or a reverse proxy |
| `ACCESS_KEY` | *(empty)* | When set, every `/auth` and `/api` request must send header `X-Access-Key` |
| `TRUST_PROXY` | *(empty)* | Express `trust proxy` value (e.g. `1`) when running behind Nginx, Caddy or Cloudflare |
| `DATA_DIR` | `./data` | Where integration settings, API keys and the encryption key are stored |
| `APP_SECRET` | *(empty)* | Encryption key source. If empty, a random key is created in `DATA_DIR/.secret` |

> [!IMPORTANT]
> Never commit `data/`. It holds your encrypted GoBiz tokens, API key hashes, the webhook secret and (when `APP_SECRET` is not set) the encryption key itself. It is already listed in `.gitignore`. Back it up privately.

## Deploying

### VPS (recommended)

Run it as a long-lived Node process so the payment worker and webhooks keep running. Example with PM2:

```bash
npm install --omit=dev
HOST=127.0.0.1 PORT=3015 TRUST_PROXY=1 APP_SECRET='change-me-long-random' \
  npx pm2 start app.js --name gomerch
```

Put a reverse proxy with HTTPS in front of it, for example Caddy:

```
gomerch.example.com {
    reverse_proxy 127.0.0.1:3015
}
```

### Vercel

A `vercel.json` is included, but serverless has limits. The file system is temporary, so `data/` (integration settings, API keys) is lost between invocations. The background payment worker and webhook retries also do not run. Vercel is fine for the dashboard and the token-based `/api` endpoints. Use a VPS for the integration API v1.

## API overview

Full request and response examples are at `/docs` in the running app.

### Dashboard API (GoBiz token)

These endpoints take the GoBiz access token in the request body (`token`). When `ACCESS_KEY` is set, also send `X-Access-Key`.

| Method | Path | Body | Description |
|---|---|---|---|
| POST | `/auth/otp` | `phone` or `email` | Request a login OTP |
| POST | `/auth/verify` | `otp`, `otp_token` | Verify OTP and get access and refresh tokens |
| POST | `/auth/refresh/token` | `refresh_token` | Get a new access token |
| POST | `/api/validate` | `token` | Check that a token is still valid |
| POST | `/api/me` | `token` | Merchant profile |
| GET | `/api/qris/create` | query `amount`, `static_qr`, `unique_code` | Dynamic QRIS as PNG. Session info in `X-QRIS-*` headers |
| POST | `/api/qris/create` | `amount`, `static_qr`, `unique_code` | Dynamic QRIS as JSON (`qris_id`, `qr_string`, `qr_image`) |
| POST | `/api/qris/status` | `token`, `qris_id` | `PENDING` or `PAID` |
| POST | `/api/payouts` | `token` | Payout data |
| POST | `/api/history` | `token`, optional `startTime` | Transaction history |

### Integration API v1 (API key)

Set up once in the dashboard under **Integration**:

1. Save your master (static) QRIS.
2. Connect GoBiz so the server can check payments.
3. Create an API key.
4. Optionally set a webhook URL.

Send the key as `Authorization: Bearer gm_live_…` (or `X-API-Key`).

| Method | Path | Description |
|---|---|---|
| GET | `/v1/merchant` | Merchant name, NMID, city, and whether QRIS, payment check and webhook are ready |
| POST | `/v1/qris` | Create a QRIS. Body: `amount`, optional `reference_id`, `unique_code` (default `true`), `expires_in_minutes` (1–1440, default 30) |
| GET | `/v1/qris/:id` | QRIS status by id |
| GET | `/v1/qris?reference_id=…` | QRIS status by your order reference |

Example:

```bash
curl -X POST https://gomerch.example.com/v1/qris \
  -H "Authorization: Bearer gm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{"amount": 25000, "reference_id": "ORDER-1001"}'
```

Calling `POST /v1/qris` again with the same `reference_id` and amount returns the same QRIS (`"idempotent": true`). The same `reference_id` with a different amount returns `409 REFERENCE_CONFLICT`.

### Webhooks

When a payment is detected, GoMerch sends `POST` to your webhook URL:

```
X-GoMerch-Event: qris.paid
X-GoMerch-Timestamp: 1767225600
X-GoMerch-Signature: sha256=<hex>
```

The signature is `HMAC-SHA256(webhook_secret, timestamp + "." + raw_body)`. Verify it in Node.js:

```js
const crypto = require('crypto');

function verify(rawBody, headers, secret) {
    const expected = crypto.createHmac('sha256', secret)
        .update(`${headers['x-gomerch-timestamp']}.${rawBody}`)
        .digest('hex');
    const given = String(headers['x-gomerch-signature'] || '').replace(/^sha256=/, '');
    return given.length === expected.length &&
        crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}
```

Reply with any `2xx` status. Other responses are retried up to 6 times with exponential backoff, starting at 30 seconds.

## Project layout

```
app.js                 Express app: dashboard API, auth, QRIS, security headers
GoMerchant.js          GoBiz client (OTP login, profile, journals, payouts)
routes/integration.js  Integration settings and public API v1
lib/integration.js     Master QRIS, stored tokens, API keys, webhooks, worker
lib/qris.js            QRIS TLV parser, CRC16, dynamic QRIS builder
lib/qrisStore.js       QRIS sessions and payment claims
lib/payments.js        Matches journal entries to pending QRIS
lib/storage.js         JSON storage with AES-256-GCM secrets
lib/rateLimit.js       In-memory rate limiter
views/                 Dashboard (index.ejs) and API docs (docs.ejs)
public/vendor/         Tailwind and Lucide, served locally
test/                  node:test suites
```

## Limitations

- QRIS sessions and payment claims are saved in `data/` and survive restarts. Sessions are dropped after 24 hours, claims after 48 hours.
- Payment detection matches by amount and time. Keep `unique_code` on when several customers may pay the same price at the same time.
- Rate limits are in memory and per process. Running several instances needs a shared limiter.

## License

[MIT](LICENSE) © 2026 Edo Rabmadhani

## Contact

- Email: edo.rabmadhani@gmail.com
- WhatsApp: +62 813-3348-9098
