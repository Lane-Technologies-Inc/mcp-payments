import {SignJWT} from 'jose';
import {describe, expect, it} from 'vitest';
import {AP2Mandate, verifyChargeReceiptJws} from '../ap2.js';
import {generateLaneKeyPair, type LaneKeyPair} from '../signing.js';
import {CartMandate} from './cart-mandate.js';
import {ChargeReceipt} from './receipts.js';
import {hookSigner, keySigner, type Signer} from '../signer/signers.js';
import {HOOK_JWKS_URI, webCryptoHook} from '../../fixtures/signer-hook.fixture.js';

const nowSec = 1_790_000_000;
const claims = {
  iss: 'https://shop.example/mcp',
  jti: 'rcp_1',
  iat: nowSec,
  checkout_id: 'chk_1',
  payment_mandate_id: 'pm_1',
  line_item_id: 'p1',
  amount_cents: 300,
  idempotency_key: 'k1',
};
const header = (jws: string): unknown => JSON.parse(Buffer.from(jws.split('.')[0]!, 'base64url').toString('utf8'));
const signRaw = (key: LaneKeyPair, payload: Record<string, unknown>, typ = 'lane+charge-receipt+jwt') =>
  new SignJWT(payload).setProtectedHeader({alg: 'ES256', kid: key.kid, typ}).sign(key.privateKey);

describe('ChargeReceipt', () => {
  it('is the merchant-signed receipt of one charge, not an AP2 mandate: no vct, no links, the jti as its id', () => {
    const receipt = new ChargeReceipt({...claims, follows: 'k0'});
    expect(receipt).not.toBeInstanceOf(AP2Mandate);
    expect(receipt.jwtType).toBe('lane+charge-receipt+jwt');
    expect(receipt.id).toBe('rcp_1');
    expect(receipt.jws).toBeUndefined();
    expect(receipt.toJwtClaims()).toEqual({...claims, follows: 'k0'});
  });

  it.each<[string, (key: LaneKeyPair) => Signer]>([
    ['the merchant keys', (key) => keySigner([key], HOOK_JWKS_URI)],
    ['the merchant signing hook', (key) => hookSigner(webCryptoHook(key))],
  ])('signs through %s, and verifyChargeReceiptJws answers the receipt with its JWS', async (_way, signer) => {
    const key = await generateLaneKeyPair({kid: 'm-1'});
    const jws = await signer(key).sign(new ChargeReceipt({...claims, reason: 'one task'}));
    expect(header(jws)).toEqual({alg: 'ES256', kid: 'm-1', typ: 'lane+charge-receipt+jwt'});
    const verified = await verifyChargeReceiptJws(jws, key.publicKey);
    expect(verified.toJwtClaims()).toEqual({...claims, reason: 'one task'});
    expect(verified.jws).toBe(jws);
  });

  it('refuses a JWS with another typ, a mandate JWS, and a signature of another key', async () => {
    const [key, other] = await Promise.all([generateLaneKeyPair(), generateLaneKeyPair()]);
    await expect(verifyChargeReceiptJws(await signRaw(key, claims, 'ap2+billing-event+jwt'), key.publicKey)).rejects.toThrow();
    const cart = await keySigner([key], HOOK_JWKS_URI).sign(
      new CartMandate({
        iss: claims.iss,
        sub: 'session:1',
        jti: 'cm_1',
        iat: nowSec,
        exp: nowSec + 600,
        checkout_id: 'chk_1',
        cart_hash: 'sha256:' + 'a'.repeat(64),
        tool_call: {tool_name: 'run', args_hash: 'sha256:' + 'b'.repeat(64)},
        line_items: [],
        maximum_total_cents: 300,
        currency: 'USD',
        accepted_processors: ['https://pay.example/client.json'],
      }),
    );
    await expect(verifyChargeReceiptJws(cart, key.publicKey)).rejects.toThrow();
    await expect(verifyChargeReceiptJws(await signRaw(key, claims), other.publicKey)).rejects.toThrow();
  });

  it.each<[string, Record<string, unknown>]>([
    ['amount is text', {...claims, amount_cents: '300'}],
    ['amount is a fraction', {...claims, amount_cents: 1.5}],
    ['amount is negative', {...claims, amount_cents: -1}],
    ['payment mandate is missing', {...claims, payment_mandate_id: undefined}],
    ['idempotency key is blank', {...claims, idempotency_key: ''}],
    ['follows is not text', {...claims, follows: 3}],
    ['iat is a fraction of a second', {...claims, iat: nowSec + 0.5}],
  ])('refuses a signed receipt whose %s', async (_case, payload) => {
    const key = await generateLaneKeyPair();
    await expect(verifyChargeReceiptJws(await signRaw(key, payload), key.publicKey)).rejects.toThrow(/charge receipt/);
  });

  it('refuses claims of the wrong shape at construction', () => {
    expect(() => new ChargeReceipt({...claims, amount_cents: -5})).toThrow(/charge receipt/);
  });
});
