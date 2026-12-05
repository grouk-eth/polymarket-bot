// Minimal Exness Trader API client: Ed25519-signed requests (EXN-* headers), access-point
// discovery, candles, account, snapshot, open/close position, operation status.
// Docs: https://www.exness-api.com (request signing, Trader API reference).
'use strict';
const { createHash, createPrivateKey, createPublicKey, sign, randomUUID } = require('crypto');

function loadKey(text) {
  const input = String(text || '').trim();
  if (input.startsWith('-----BEGIN PRIVATE KEY-----')) return createPrivateKey(input);
  if (!/^[0-9a-fA-F]{128}$/.test(input)) throw new Error('EXN_PRIVATE_KEY must be 128 hex chars or a PKCS#8 PEM');
  const raw = Buffer.from(input, 'hex');
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), raw.subarray(0, 32)]), format: 'der', type: 'pkcs8' });
  const pub = createPublicKey(key).export({ format: 'jwk' });
  if (!Buffer.from(pub.x || '', 'base64url').equals(raw.subarray(32))) throw new Error('Private key public half does not match its seed');
  return key;
}

function signHeaders({ apiKey, key, method, path, body = '', idem = '', timestamp = Date.now() }) {
  const payload = Buffer.from(JSON.stringify({
    api_key: apiKey, idempotency_key: idem, timestamp, sign_version: 1, method, path,
    body_hash: createHash('sha256').update(Buffer.from(body, 'utf8')).digest('base64url'),
  }), 'utf8');
  return {
    'EXN-API-KEY': apiKey, 'EXN-IDEMPOTENCY-KEY': idem, 'EXN-TIMESTAMP': String(timestamp), 'EXN-SIGN-VERSION': '1',
    'EXN-DATA': payload.toString('base64url'), 'EXN-SIGN': sign(null, payload, key).toString('base64url'),
  };
}

class Exness {
  constructor({ apiKey, privateKey, accountId, gateway }) {
    const clean = (v) => String(v || '').replace(/["'\u201c\u201d\u2018\u2019\s]/g, '');
    apiKey = clean(apiKey); accountId = clean(accountId); gateway = clean(gateway);
    if (!apiKey || !privateKey || !accountId || !gateway) throw new Error('Exness credentials incomplete');
    if (!/^https?:\/\//.test(gateway)) gateway = 'https://' + gateway; // DNS widget may show a bare host
    this.apiKey = apiKey; this.key = loadKey(String(privateKey).replace(/["\u201c\u201d]/g, '')); this.acc = accountId;
    this.gateway = new URL(gateway).origin; this.base = null;
  }
  async req(method, path, { body, base, write } = {}) {
    const text = body == null ? '' : JSON.stringify(body);
    const idem = write ? randomUUID() : '';
    for (let attempt = 0; attempt < 3; attempt++) {
      const headers = { ...signHeaders({ apiKey: this.apiKey, key: this.key, method, path, body: text, idem }), accept: 'application/json' };
      if (text) headers['content-type'] = 'application/json';
      const r = await fetch((base || this.base) + path, { method, headers, body: text || undefined, signal: AbortSignal.timeout(15000) });
      const out = await r.json().catch(() => ({}));
      if (r.status === 429 || r.status === 503) { await new Promise((ok) => setTimeout(ok, 1000 * (Number(r.headers.get('retry-after')) || 2 ** attempt))); continue; }
      if (!r.ok && r.status !== 202) { const e = new Error(`${method} ${path.split('?')[0]} → ${r.status} ${out.error_message || ''}`); e.status = r.status; e.body = out; throw e; }
      return out;
    }
    throw new Error(`${method} ${path.split('?')[0]} rate limited`);
  }
  async connect() {
    const d = await this.req('GET', `/v1/trading/access-point?account_id=${this.acc}`, { base: this.gateway });
    if (!d.access_point) throw new Error('No access_point in discovery response');
    this.base = new URL(d.access_point).origin; return this.base;
  }
  account() { return this.req('GET', `/v1/configuration/accounts/${this.acc}/account`); }
  limits() { return this.req('GET', `/v1/configuration/accounts/${this.acc}/limits`); }
  conditions(sym) { return this.req('GET', `/v1/configuration/accounts/${this.acc}/instruments/${sym}/conditions`); }
  snapshot() { return this.req('GET', `/v1/trading/accounts/${this.acc}/snapshot`); }
  operation(id) { return this.req('GET', `/v1/trading/accounts/${this.acc}/operations/${id}`); }
  // One request may only cover so many candles (the limit is per account): split the range and shrink the chunk if the API rejects it.
  async candles(sym, from, to) {
    const out = []; let t = from.getTime(); const end = to.getTime();
    this.chunkMin = this.chunkMin || 1000;
    while (t < end) {
      const t1 = Math.min(end, t + this.chunkMin * 60000);
      let r;
      try { r = await this.req('GET', `/v1/market-data/accounts/${this.acc}/candles?instrument=${encodeURIComponent(sym)}&price_type=both&timeframe=M1&from=${encodeURIComponent(new Date(t).toISOString())}&to=${encodeURIComponent(new Date(t1).toISOString())}`); }
      catch (e) { if (/INVALID_TIME_RANGE/.test(e.message) && this.chunkMin > 30) { this.chunkMin = Math.floor(this.chunkMin / 2); continue; } throw e; }
      for (const c of r.candles || []) if (c.bid && c.ask) out.push({ t: Date.parse(c.time), bo: c.bid.open, bh: c.bid.high, bl: c.bid.low, bc: c.bid.close, ao: c.ask.open, ah: c.ask.high, al: c.ask.low, ac: c.ask.close });
      t = t1;
    }
    return out;
  }
  openPosition({ sym, side, volume, sl, tp, comment }) {
    const body = { instrument: sym, side, volume: String(volume) };
    if (sl != null) body.stop_loss_price = String(sl);
    if (tp != null) body.take_profit_price = String(tp);
    if (comment) body.comment = comment;
    return this.req('POST', `/v1/trading/accounts/${this.acc}/positions`, { body, write: true });
  }
  closePosition(positionId) { return this.req('DELETE', `/v1/trading/accounts/${this.acc}/positions/${positionId}`, { write: true }); }
}

module.exports = { Exness, signHeaders, loadKey };
