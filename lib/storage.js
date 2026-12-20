'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Small JSON file storage with AES-256-GCM encryption for secret values.
// Key comes from APP_SECRET env, or a random key saved in <dataDir>/.secret (mode 0600).

class Storage {
    constructor(dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data')) {
        this.dir = dataDir;
        fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        this.key = this.loadKey();
    }

    loadKey() {
        if (process.env.APP_SECRET) return crypto.createHash('sha256').update(process.env.APP_SECRET).digest();
        const file = path.join(this.dir, '.secret');
        if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
        return Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
    }

    encrypt(plain) {
        if (plain == null) return null;
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
        const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
        return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), enc.toString('base64')].join(':');
    }

    decrypt(blob) {
        if (!blob) return null;
        const [v, iv, tag, data] = String(blob).split(':');
        if (v !== 'v1') throw new Error('Unknown secret format');
        const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64'));
        decipher.setAuthTag(Buffer.from(tag, 'base64'));
        return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
    }

    read(name, fallback) {
        try {
            return JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8'));
        } catch (e) {
            if (e.code !== 'ENOENT') console.error(`[storage] cannot read ${name}:`, e.message);
            return fallback;
        }
    }

    // Atomic write: temp file + rename, so a crash never leaves half a file.
    write(name, value) {
        const file = path.join(this.dir, name);
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
        fs.renameSync(tmp, file);
    }
}

module.exports = { Storage };
