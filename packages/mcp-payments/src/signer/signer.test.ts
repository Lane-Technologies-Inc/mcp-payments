import type {MessageInitShape} from '@bufbuild/protobuf';
import {createRouterTransport} from '@connectrpc/connect';
import {generateKeyPair} from 'jose';
import {describe, expect, it} from 'vitest';
import {LanePaymentsError} from '../index.js';
import {AP2Mandate, verifyChargeReceiptJws} from '../ap2.js';
import {Ap2CryptoError, generateLaneKeyPair, type LaneKeyPair, type SignerConfig} from '../signing.js';
import {CartMandate, computeCartHash, verifyCartMandateJws} from '../mandates/cart-mandate.js';
import {DeliveryAttestationMandate, OrderConfirmationMandate, verifyDeliveryAttestationJws, verifyOrderConfirmationJws} from '../mandates/receipts.js';
import {ChargeReceipt} from '../mandates/receipts.js';
import type {Signable} from '../mandates/mandate.js';
import {RefusalCode as ProtoRefusalCode} from '@getonlane/mcp-payments-proto/common/v1';
import type {SignMandateRequest, SignMandateResponseSchema} from '@getonlane/mcp-payments-proto/merchant/v1';
import {MandateSigningService} from '@getonlane/mcp-payments-proto/merchant/v1';
import {LANE_PROCESSOR} from '../transport/providers.js';
import {processorClients} from '../transport/connect.js';
import {mandateKindCodec} from '../lib/proto.js';
import {hookSigner, keySigner, managedSigner} from './signers.js';
import {HOOK_JWKS_URI, webCryptoHook} from '../../fixtures/signer-hook.fixture.js';

const nowSec = 1_790_000_000;
const text = (segment: string): string => Buffer.from(segment, 'base64url').toString('utf8');

const SIGNER_CART_HASH = await computeCartHash({
  resource: 'https://shop.example/mcp',
  checkoutId: 'chk_signer_1',
  sessionOwner: 'session:abc',
  toolCall: {tool_name: 'run_report', args_hash: 'sha256:' + 'b'.repeat(64)},
  lineItems: [],
  maximumTotalCents: 1500,
  acceptedProcessors: ['https://pay.example/client.json'],
});

const KINDS: ReadonlyArray<{
  typ: string;
  mandate: () => Signable;
  verify: (jws: string, key: LaneKeyPair['publicKey']) => Promise<unknown>;
}> = [
  {
    typ: 'ap2+cart+jwt',
    mandate: () => {
      const toolCall = {tool_name: 'run_report', args_hash: 'sha256:' + 'b'.repeat(64)};
      const acceptedProcessors = ['https://pay.example/client.json'];
      return new CartMandate({
        iss: 'https://shop.example/mcp',
        sub: 'session:abc',
        jti: 'cm_signer_1',
        iat: nowSec,
        exp: nowSec + 600,
        checkout_id: 'chk_signer_1',
        cart_hash: SIGNER_CART_HASH,
        tool_call: toolCall,
        line_items: [],
        maximum_total_cents: 1500,
        currency: 'USD',
        accepted_processors: acceptedProcessors,
      });
    },
    verify: (jws, key) => verifyCartMandateJws(jws, key, {now: () => nowSec}),
  },
  {
    typ: 'lane+charge-receipt+jwt',
    mandate: () =>
      new ChargeReceipt({
        iss: 'https://shop.example/mcp',
        jti: 'rcp_signer_1',
        iat: nowSec,
        checkout_id: 'chk_signer_1',
        payment_mandate_id: 'pm_1',
        idempotency_key: 'k1',
        line_item_id: 'p1',
        amount_cents: 300,
      }),
    verify: (jws, key) => verifyChargeReceiptJws(jws, key, {now: () => nowSec}),
  },
  {
    typ: 'ap2+order+jwt',
    mandate: () =>
      new OrderConfirmationMandate({
        iss: 'https://shop.example/mcp',
        iat: nowSec,
        order_id: 'ord_1',
        checkout_id: 'chk_signer_1',
        cart_hash: 'sha256:' + 'a'.repeat(64),
        payment_mandate_id: 'pm_1',
      }),
    verify: (jws, key) => verifyOrderConfirmationJws(jws, key, {now: () => nowSec}),
  },
  {
    typ: 'ap2+delivery+jwt',
    mandate: () =>
      new DeliveryAttestationMandate({
        iss: 'https://shop.example/mcp',
        iat: nowSec,
        order_id: 'ord_1',
        checkout_id: 'chk_signer_1',
        cart_hash: 'sha256:' + 'a'.repeat(64),
        proof_hash: 'sha256:' + 'c'.repeat(64),
      }),
    verify: (jws, key) => verifyDeliveryAttestationJws(jws, key, {now: () => nowSec}),
  },
];

describe('the local key signer', () => {
  it.each(KINDS)('signs $typ with the header {alg, kid, typ} and the claims JSON, and the public key verifies it', async ({typ, mandate, verify}) => {
    const key = await generateLaneKeyPair({kid: 'local-1'});
    const signer = keySigner([key], HOOK_JWKS_URI);
    const m = mandate();
    const [header, payload] = (await signer.sign(m)).split('.');
    expect(text(header!)).toBe(`{"alg":"ES256","kid":"local-1","typ":"${typ}"}`);
    expect(text(payload!)).toBe(JSON.stringify(m.toJwtClaims()));
    await expect(verify(await signer.sign(m), key.publicKey)).resolves.toBeDefined();
    expect(signer.mode).toBe('self_managed');
    expect(signer.signingJwksUri()?.href).toBe(HOOK_JWKS_URI.href);
  });

  it('signs with the first key pair and refuses an empty list', async () => {
    const [first, second] = await Promise.all([generateLaneKeyPair({kid: 'first'}), generateLaneKeyPair({kid: 'second'})]);
    const jws = await keySigner([first, second], HOOK_JWKS_URI).sign(KINDS[0]!.mandate());
    expect(JSON.parse(text(jws.split('.')[0]!)).kid).toBe('first');
    expect(() => keySigner([], HOOK_JWKS_URI)).toThrow(RangeError);
  });
});

describe('the merchant signing hook', () => {
  it.each(KINDS)('signs $typ through the hook, and the verify function of the kind accepts the JWS', async ({mandate, verify}) => {
    const key = await generateLaneKeyPair({kid: 'hook-1'});
    const jws = await hookSigner(webCryptoHook(key)).sign(mandate());
    await expect(verify(jws, key.publicKey)).resolves.toBeDefined();
  });

  it('signs with an EdDSA hook', async () => {
    const {publicKey, privateKey} = await generateKeyPair('EdDSA', {crv: 'Ed25519'});
    const key = {kid: 'ed-1', publicKey, privateKey, alg: 'EdDSA'};
    const jws = await hookSigner(webCryptoHook(key, {alg: 'EdDSA'})).sign(KINDS[0]!.mandate());
    expect(JSON.parse(text(jws.split('.')[0]!)).alg).toBe('EdDSA');
    await expect(verifyCartMandateJws(jws, publicKey, {now: () => nowSec})).resolves.toBeInstanceOf(CartMandate);
  });

  it('hands the hook exactly the JWS signing input, the same bytes that the local keys sign', async () => {
    const key = await generateLaneKeyPair({kid: 'hook-2'});
    const hook = webCryptoHook(key);
    const m = KINDS[0]!.mandate();
    const jws = await hookSigner(hook).sign(m);
    const local = await keySigner([key], HOOK_JWKS_URI).sign(m);
    expect(hook.seen).toHaveLength(1);
    expect(hook.seen[0]).toBeInstanceOf(Uint8Array);
    const input = new TextDecoder().decode(hook.seen[0]);
    expect(input).toBe(jws.split('.').slice(0, 2).join('.'));
    expect(input).toBe(local.split('.').slice(0, 2).join('.'));
  });

  it('answers self_managed and the JWKS URL of the hook', async () => {
    const signer = hookSigner(webCryptoHook(await generateLaneKeyPair()));
    expect(signer.mode).toBe('self_managed');
    expect(signer.signingJwksUri()?.href).toBe(HOOK_JWKS_URI.href);
  });

  it.each([
    ['no sign function', {sign: undefined}, TypeError, /signer\.sign/],
    ['an HMAC algorithm', {alg: 'HS256'}, RangeError, /signer\.alg/],
    ['the none algorithm', {alg: 'none'}, RangeError, /signer\.alg/],
    ['an empty key id', {kid: ' '}, TypeError, /signer\.kid/],
    ['a JWKS URL on plain http', {signingJwksUri: new URL('http://shop.example/jwks.json')}, TypeError, /signer\.signingJwksUri/],
    ['a JWKS URL as a string', {signingJwksUri: 'https://shop.example/jwks.json'}, TypeError, /signer\.signingJwksUri/],
  ] as const)('refuses a hook with %s at construction', async (_case, patch, error, message) => {
    const hook = {...webCryptoHook(await generateLaneKeyPair()), ...patch} as unknown as SignerConfig;
    expect(() => hookSigner(hook)).toThrow(error);
    expect(() => hookSigner(hook)).toThrow(message);
  });

  it.each([
    ['a DER signature for ES256', 'ES256', () => new Uint8Array(71)],
    ['a short EdDSA signature', 'EdDSA', () => new Uint8Array(63)],
    ['a short RS256 signature', 'RS256', () => new Uint8Array(128)],
    ['an ArrayBuffer', 'ES256', () => new ArrayBuffer(64)],
    ['a base64url string', 'ES256', () => 'A'.repeat(86)],
  ] as const)('refuses %s at signing time', async (_case, alg, answer) => {
    const hook: SignerConfig = {kid: 'k', alg, signingJwksUri: HOOK_JWKS_URI, sign: async () => answer() as Uint8Array};
    await expect(hookSigner(hook).sign(KINDS[0]!.mandate())).rejects.toBeInstanceOf(Ap2CryptoError);
  });
});

describe('managedSigner', () => {
  const kms = (answer: (req: SignMandateRequest) => Promise<MessageInitShape<typeof SignMandateResponseSchema>> | MessageInitShape<typeof SignMandateResponseSchema>) => {
    const sent: SignMandateRequest[] = [];
    const transport = createRouterTransport((router) =>
      router.service(MandateSigningService, {
        signMandate: async (req) => {
          sent.push(req);
          return answer(req);
        },
      }),
    );
    return {sent, rpc: processorClients(transport)};
  };

  it('sends each built-in kind with its claims to SignMandate, and refuses another kind before any request', async () => {
    const {sent, rpc} = kms(() => ({outcome: {case: 'signed', value: {jws: 'h.p.s'}}}));
    const signer = managedSigner({rpc, provider: LANE_PROCESSOR});
    for (const kind of KINDS) expect(await signer.sign(kind.mandate())).toBe('h.p.s');
    expect(sent.map((s) => mandateKindCodec.fromProto(s.kind, 'kind'))).toEqual(['cart', 'charge_receipt', 'order_confirmation', 'delivery_attestation']);
    expect(sent[0]!.claims).toMatchObject({checkout_id: 'chk_signer_1'});
    class Warranty extends AP2Mandate<'warranty'> {
      get kind() {
        return 'warranty' as const;
      }
      get jwtType() {
        return 'acme+warranty+jwt';
      }
      get vct() {
        return 'acme.warranty.1';
      }
    }
    await expect(signer.sign(new Warranty({iss: 'https://shop.example/mcp'}))).rejects.toThrow(TypeError);
    expect(sent).toHaveLength(4);
  });

  it('names the merchant key set that the provider publishes for a merchant id, and learns the one that the processor answers', async () => {
    const key = await generateLaneKeyPair();
    const jwksUri = 'https://id.getonlane.com/merchants/m_2/.well-known/jwks.json';
    const lane = keySigner(key, new URL(jwksUri));
    const {rpc} = kms(async () => ({outcome: {case: 'signed', value: {jws: await lane.sign(KINDS[0]!.mandate()), signingJwksUrl: jwksUri}}}));
    expect(managedSigner({rpc, provider: LANE_PROCESSOR, merchantId: 'mch 1'}).signingJwksUri()?.href).toBe(
      LANE_PROCESSOR.keys!.merchantJwksUrl!.replace('{merchant_id}', 'mch%201'),
    );
    const signer = managedSigner({rpc, provider: LANE_PROCESSOR});
    expect(signer.mode).toBe('managed');
    expect(signer.signingJwksUri()).toBeUndefined();
    const jws = await signer.sign(KINDS[0]!.mandate());
    expect(signer.signingJwksUri()?.href).toBe(jwksUri);
    expect(await KINDS[0]!.verify(jws, key.publicKey)).toMatchObject({checkout_id: 'chk_signer_1'});
  });

  it('throws LanePaymentsError with the code of a refusal, and for an answer without a jws', async () => {
    const refused = managedSigner({rpc: kms(() => ({outcome: {case: 'refusal', value: {code: ProtoRefusalCode.STORE_CONFLICT, message: 'changed'}}})).rpc, provider: LANE_PROCESSOR});
    const err = await refused.sign(KINDS[0]!.mandate()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LanePaymentsError);
    expect(err).toMatchObject({code: 'store_conflict'});
    const empty = managedSigner({rpc: kms(() => ({outcome: {case: 'signed', value: {jws: ''}}})).rpc, provider: LANE_PROCESSOR});
    await expect(empty.sign(KINDS[0]!.mandate())).rejects.toMatchObject({name: 'LanePaymentsError', code: 'internal'});
    for (const badUrl of [
      'http://keys.evil.example/jwks.json',
      'javascript:alert(1)',
      'https://user:pass@id.getonlane.com/jwks.json',
      'https://keys.evil.example/merchants/m_2/jwks.json',
      'https://id.getonlane.com/jwks.json?redirect=1',
      'https://id.getonlane.com/jwks.json#frag',
    ]) {
      const bad = managedSigner({rpc: kms(() => ({outcome: {case: 'signed', value: {jws: 'h.p.s', signingJwksUrl: badUrl}}})).rpc, provider: LANE_PROCESSOR});
      await expect(bad.sign(KINDS[0]!.mandate())).rejects.toMatchObject({name: 'LanePaymentsError', status: 502, code: 'internal'});
    }
  });
});
