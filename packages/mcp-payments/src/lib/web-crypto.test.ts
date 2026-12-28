import {createHash, createHmac, hkdfSync} from 'node:crypto';
import {describe, expect, it} from 'vitest';
import {createLanePayments} from '../index.js';
import {GuestCaller} from '../client/guest.js';
import {AP2Mandate, signJws} from '../mandates/mandate.js';
import {OrderConfirmationMandate, computeOrderRollup} from '../mandates/receipts.js';
import {generateLaneKeyPair} from './crypto.js';
import {
  base64Decode,
  base64Encode,
  base64UrlDecode,
  base64UrlDecodeString,
  base64UrlEncode,
  bytesToHex,
  hkdfSha256HmacKey,
  hmacSha256Base64,
  hmacSha256Base64Url,
  hmacSha256Bytes,
  randomBytesWeb,
  randomUuidWeb,
  sha256Base64Url,
  sha256Bytes,
  sha256Hex,
  timingSafeEqualBytes,
  utf8ByteLength,
  utf8Decode,
  utf8Encode,
} from './web-crypto.js';

class TestMandate extends AP2Mandate<'test'> {
  get kind() {
    return 'test' as const;
  }
  get jwtType() {
    return 'test+jwt';
  }
  get vct() {
    return 'test.1';
  }
}

describe('web-crypto primitives match Node crypto byte-for-byte', () => {
  const samples = ['', 'hello world', 'café naïve 日本語 🚀', JSON.stringify({a: 1, b: [true, null, 'x']}), 'A'.repeat(100_000)];

  it('matches SHA-256 hex, bytes, and base64url across ASCII, UTF-8, and large payloads', async () => {
    for (const text of samples) {
      const expectedBytes = createHash('sha256').update(text, 'utf8').digest();
      expect(await sha256Hex(text)).toBe(expectedBytes.toString('hex'));
      expect(await sha256Base64Url(text)).toBe(expectedBytes.toString('base64url'));
      expect(Buffer.from(await sha256Bytes(utf8Encode(text)))).toEqual(expectedBytes);
      expect(utf8ByteLength(text)).toBe(Buffer.byteLength(text, 'utf8'));
      expect(utf8Decode(utf8Encode(text))).toBe(text);
    }
  });

  it('matches base64, base64url, and hex encoding round-trips including multi-chunk buffers', () => {
    const sizes = [0, 1, 2, 3, 32, 256, 70_000];
    for (const size of sizes) {
      const bytes = new Uint8Array(size);
      for (let i = 0; i < size; i += 1) bytes[i] = (i * 37 + 13) & 0xff;
      const nodeBuf = Buffer.from(bytes);
      expect(bytesToHex(bytes)).toBe(nodeBuf.toString('hex'));
      const b64 = base64Encode(bytes);
      expect(b64).toBe(nodeBuf.toString('base64'));
      expect(Buffer.from(base64Decode(b64))).toEqual(nodeBuf);
      const b64u = base64UrlEncode(bytes);
      expect(b64u).toBe(nodeBuf.toString('base64url'));
      expect(Buffer.from(base64UrlDecode(b64u))).toEqual(nodeBuf);
    }
    expect(base64UrlDecodeString(base64UrlEncode('héllo/world+1='))).toBe('héllo/world+1=');
    expect(() => base64UrlDecode('invalid+chars')).toThrow(TypeError);
    expect(() => base64UrlDecode('a')).toThrow(TypeError);
  });

  it('matches HMAC-SHA256 and HKDF-SHA256 derived HMAC keys with Node crypto', async () => {
    const rawKey = new Uint8Array(32);
    for (let i = 0; i < 32; i += 1) rawKey[i] = i + 1;
    const message = 'msg_1.1700000000.{"ok":true}';
    expect(await hmacSha256Base64(rawKey, message)).toBe(createHmac('sha256', rawKey).update(message).digest('base64'));
    expect(await hmacSha256Base64Url(rawKey, message)).toBe(createHmac('sha256', rawKey).update(message).digest('base64url'));
    expect(Buffer.from(await hmacSha256Bytes(rawKey, utf8Encode(message)))).toEqual(createHmac('sha256', rawKey).update(message).digest());

    const secret = 'mcps_test_guest_parity_secret';
    const salt = 'lane/guest/v1';
    const info = JSON.stringify(['mcpc_123', 'https://shop.example/mcp']);
    const nodeDerived = Buffer.from(hkdfSync('sha256', secret, salt, info, 32));
    const webKey = await hkdfSha256HmacKey(secret, salt, info, 32);
    expect(await hmacSha256Base64Url(webKey, message)).toBe(createHmac('sha256', nodeDerived).update(message).digest('base64url'));
  });

  it('compares byte arrays in constant time and generates Web Crypto randomness', () => {
    expect(timingSafeEqualBytes(utf8Encode('abc'), utf8Encode('abc'))).toBe(true);
    expect(timingSafeEqualBytes(utf8Encode('abc'), utf8Encode('abd'))).toBe(false);
    expect(timingSafeEqualBytes(utf8Encode('abc'), utf8Encode('abcd'))).toBe(false);
    expect(randomBytesWeb(16)).toHaveLength(16);
    expect(randomUuidWeb()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe('async Web Crypto boundary behaviors', () => {
  it('constructs GuestCaller synchronously, mints Node-compatible guest refs, and rejects tampered or expired refs', async () => {
    const secret = 'mcps_test_guest_secret';
    const clientId = 'mcpc_guest_1';
    const resource = 'https://shop.example/mcp';
    const guest = new GuestCaller(secret, clientId, resource);
    const quoteId = 'report:deadbeef';
    const contractHash = `sha256:${'a'.repeat(64)}`;

    const fresh = await guest.scope(undefined, quoteId, contractHash);
    expect(fresh).not.toBeNull();
    if (!fresh || fresh.checkoutId !== undefined) throw new Error('expected fresh guest scope');
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const ref = await fresh.sign({checkoutId: 'chk_guest_1', expiresAt});

    const [payload, mac] = ref.split('.');
    const nodeKey = Buffer.from(hkdfSync('sha256', secret, 'lane/guest/v1', JSON.stringify([clientId, resource]), 32));
    const nodeMac = createHmac('sha256', nodeKey).update(JSON.stringify([quoteId, contractHash, payload])).digest('base64url');
    expect(mac).toBe(nodeMac);

    const verified = await guest.scope(ref, quoteId, contractHash);
    expect(verified).toEqual({caller: fresh.caller, checkoutId: 'chk_guest_1', ref});
    expect(await guest.scope(`${payload}.tampered`, quoteId, contractHash)).toBeNull();
    expect(await guest.scope(ref, 'other:quote', contractHash)).toBeNull();
    expect(await guest.scope(ref, quoteId, `sha256:${'b'.repeat(64)}`)).toBeNull();

    const expiredRef = await fresh.sign({checkoutId: 'chk_guest_2', expiresAt: new Date(Date.now() - 1_000).toISOString()});
    expect(await guest.scope(expiredRef, quoteId, contractHash)).toBeNull();
  });

  it('computes AP2Mandate.mandateHash and links mandates asynchronously', async () => {
    const target = new TestMandate({iss: 'https://shop.example/mcp', id: 'm_target', iat: 1_790_000_000});
    const source = new TestMandate({iss: 'https://shop.example/mcp', id: 'm_source', iat: 1_790_000_001});
    const targetHash = await target.mandateHash();
    expect(targetHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    await source.linkTo(target, 'confirms');
    expect(source.links).toEqual([{rel: 'confirms', targetId: 'm_target', targetHash}]);
  });

  it('verifies OrderConfirmationMandate rollup hash inside verifyJws', async () => {
    const key = await generateLaneKeyPair({kid: 'ord-key'});
    const rollup = await computeOrderRollup([], []);
    const forged = new OrderConfirmationMandate({
      iss: 'https://shop.example/mcp',
      iat: 1_790_000_000,
      order_id: 'ord_tampered',
      checkout_id: 'chk_tampered',
      cart_hash: `sha256:${'a'.repeat(64)}`,
      payment_mandate_id: 'pm_1',
      final_total_cents: rollup.final_total_cents,
      line_totals: rollup.line_totals,
      charges_hash: `sha256:${'f'.repeat(64)}`,
    });
    const jws = await signJws(key, forged);
    await expect(OrderConfirmationMandate.verifyJws(jws, key.publicKey, {now: () => 1_790_000_001})).rejects.toThrow(RangeError);
  });

  it('still throws synchronously at lane.paidTool and lane.tool wrap time on malformed lane/price annotations', () => {
    const lane = createLanePayments({
      clientId: 'mcpc_sync_wrap',
      clientSecret: 'mcps_test_sync_wrap',
      resource: new URL('https://shop.example/mcp'),
    });
    expect(() =>
      lane.paidTool(
        {name: 'bad_price', price: 100, annotations: {'lane/price': {cents: 100, currency: 'EUR'}}},
        () => 'ok',
      ),
    ).toThrow(RangeError);
    expect(() =>
      lane.tool(
        {name: 'bad_tool', annotations: {'lane/price': {cents: -5}}},
        () => 'ok',
      ),
    ).toThrow(RangeError);
  });
});
