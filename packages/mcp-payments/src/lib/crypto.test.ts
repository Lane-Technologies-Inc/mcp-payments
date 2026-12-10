import {createSecretKey, randomBytes} from 'node:crypto';
import {exportJWK, generateKeyPair, SignJWT} from 'jose';
import {describe, expect, it} from 'vitest';
import {Ap2CryptoError} from './crypto.js';
import {exportPublicJwks, generateLaneKeyPair} from './crypto.js';
import {verifySdJwtMandate} from './sd-jwt.js';
import {AP2Mandate} from '../mandates/mandate.js';
import {PaymentReceiptMandate} from '../mandates/receipts.js';
import {createDisclosure, signSdJwtMandate} from '../../fixtures/sd-jwt.fixture.js';

describe('signing JWKS export', () => {
  it('exports a public-only signing JWKS with use sig and key_ops verify', async () => {
    const sig = await generateLaneKeyPair({kid: 'sig-1'});
    const jwks = await exportPublicJwks(sig);
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).toMatchObject({kid: 'sig-1', use: 'sig', key_ops: ['verify'], alg: 'ES256', crv: 'P-256'});
    expect(jwks.keys[0]?.d).toBeUndefined();
  });

  it('mints sig_-prefixed kids by default', async () => {
    const key = await generateLaneKeyPair();
    expect(key.kid).toMatch(/^sig_/);
  });

  it('refuses a JWKS with two signing keys that share a kid', async () => {
    const [a, b] = await Promise.all([generateLaneKeyPair({kid: 'dup'}), generateLaneKeyPair({kid: 'dup'})]);
    await expect(exportPublicJwks([a, b])).rejects.toThrow(Ap2CryptoError);
  });
});

describe('native AP2 RFC 9901 SD-JWT mandate selective disclosure', () => {
  async function signed(opts: {presented?: 'email' | 'none'; kbAud?: string; withKb?: boolean} = {}) {
    const [wallet, holder] = await Promise.all([
      generateLaneKeyPair({kid: 'wallet-sig'}),
      generateLaneKeyPair({kid: 'holder-kb'}),
    ]);
    const holderJwks = await exportPublicJwks(holder);
    const now = Math.floor(Date.now() / 1000);
    const dEmail = createDisclosure('email', 'real@example.com');
    const dPayment = createDisclosure('payment_details', {type: 'network_token'});
    const token = await signSdJwtMandate({
      signingKey: wallet,
      typ: 'ap2+payment+jwt',
      payload: {
        iss: 'https://wallet.lane.test',
        sub: 'usr_1',
        aud: 'https://mcp-x.example',
        jti: 'pm_1',
        iat: now,
        exp: now + 300,
        cnf: {jwk: holderJwks.keys[0]},
      },
      disclosures: [dEmail, dPayment],
      presentedDisclosures: opts.presented === 'none' ? [] : [dEmail],
      ...(opts.withKb === false
        ? {}
        : {holderKey: {privateKey: holder.privateKey, aud: opts.kbAud ?? 'https://mcp-x.example', iat: now}}),
    });
    return {wallet, token, dEmail, now};
  }

  it('commits salted digests for every disclosure and reveals only the presented ones', async () => {
    const {wallet, token, now} = await signed();
    const verified = await verifySdJwtMandate(token, wallet.publicKey, {
      typ: 'ap2+payment+jwt',
      expectedAudience: 'https://mcp-x.example',
      now: () => now,
    });
    expect(verified.disclosedClaims).toEqual({email: 'real@example.com'});
    expect(verified.payload.email).toBe('real@example.com');
    expect(verified.payload.payment_details).toBeUndefined();
    expect(Array.isArray(verified.payload._sd) && verified.payload._sd.length).toBe(2);
  });

  it('verifies a plain compact JWS with no disclosures and no cnf', async () => {
    const wallet = await generateLaneKeyPair({kid: 'wallet-compact'});
    const now = Math.floor(Date.now() / 1000);
    const compact = await new SignJWT({
      iss: 'https://wallet.lane.test',
      sub: 'usr_1',
      aud: 'https://mcp-x.example',
      jti: 'pm_compact',
      iat: now,
      exp: now + 300,
    })
      .setProtectedHeader({alg: 'ES256', kid: wallet.kid, typ: 'ap2+payment+jwt'})
      .sign(wallet.privateKey);
    const verified = await verifySdJwtMandate(compact, wallet.publicKey, {
      typ: 'ap2+payment+jwt',
      expectedAudience: 'https://mcp-x.example',
      now: () => now,
    });
    expect(verified.disclosedClaims).toEqual({});
  });

  it('rejects stripping kb+jwt from a cnf-bound SD-JWT mandate', async () => {
    const {wallet, token, now} = await signed();
    const options = {typ: 'ap2+payment+jwt', expectedAudience: 'https://mcp-x.example', now: () => now};
    const parts = token.split('~');
    const compactOnly = parts[0]!;
    const strippedKb = `${parts.slice(0, -1).join('~')}~`;

    await expect(verifySdJwtMandate(compactOnly, wallet.publicKey, options)).rejects.toThrow(/requires a key-binding JWT/);
    await expect(verifySdJwtMandate(strippedKb, wallet.publicKey, options)).rejects.toThrow(/requires a key-binding JWT/);
  });

  it('rejects empty disclosure segments, signed-claim overwrites, prototype keys, and duplicate disclosed claim names', async () => {
    const {wallet, token, dEmail, now} = await signed();
    const options = {typ: 'ap2+payment+jwt', expectedAudience: 'https://mcp-x.example', now: () => now};
    const parts = token.split('~');
    const kb = parts[parts.length - 1]!;

    await expect(verifySdJwtMandate(`${parts[0]}~~${dEmail.encoded}~${kb}`, wallet.publicKey, options)).rejects.toThrow(/empty SD-JWT disclosure/);

    const holder = await generateLaneKeyPair({kid: 'holder-attack'});
    const holderJwks = await exportPublicJwks(holder);
    const overwriteSub = createDisclosure('sub', 'attacker');
    const protoDisclosure = createDisclosure('__proto__', {polluted: true});
    const dupA = createDisclosure('email', 'a@example.com');
    const dupB = createDisclosure('email', 'b@example.com');

    for (const [label, disclosures] of [
      ['collides with signed claim', [overwriteSub]],
      ['reserved SD-JWT disclosure claim name', [protoDisclosure]],
      ['duplicate SD-JWT disclosed claim', [dupA, dupB]],
    ] as const) {
      const badToken = await signSdJwtMandate({
        signingKey: wallet,
        typ: 'ap2+payment+jwt',
        payload: {
          iss: 'https://wallet.lane.test',
          sub: 'usr_1',
          aud: 'https://mcp-x.example',
          jti: 'pm_bad',
          iat: now,
          exp: now + 300,
          cnf: {jwk: holderJwks.keys[0]},
        },
        disclosures: [...disclosures],
        holderKey: {privateKey: holder.privateKey, aud: 'https://mcp-x.example', iat: now},
      });
      await expect(verifySdJwtMandate(badToken, wallet.publicKey, options)).rejects.toThrow(new RegExp(label));
    }
  });

  it('refuses disallowed issuer signing algorithms across verifySdJwtMandate, PaymentReceiptMandate.verifyJws, and AP2Mandate.verify', async () => {
    const es384 = await generateKeyPair('ES384');
    const now = Math.floor(Date.now() / 1000);
    const badMandate = await new SignJWT({
      iss: 'https://wallet.lane.test',
      sub: 'usr_1',
      aud: 'https://mcp-x.example',
      iat: now,
      exp: now + 300,
    })
      .setProtectedHeader({alg: 'ES384', typ: 'ap2+payment+jwt'})
      .sign(es384.privateKey);
    await expect(
      verifySdJwtMandate(badMandate, es384.publicKey, {typ: 'ap2+payment+jwt', expectedAudience: 'https://mcp-x.example', now: () => now}),
    ).rejects.toThrow();
    await expect(AP2Mandate.verify(badMandate, es384.publicKey, {expectedTyp: 'ap2+payment+jwt', now: () => now})).rejects.toThrow();

    const badReceipt = await new SignJWT({
      iss: 'https://pay.getonlane.com/.well-known/lane-processor.json',
      aud: 'https://mcp-x.example',
      iat: now,
      exp: now + 300,
      payment_mandate_id: 'pm_1',
      payment_id: 'pay_1',
      payment_status: {status: 'funds_escrowed'},
      payment_method_details: {environment: 'live', cart_hash: `sha256:${'a'.repeat(64)}`},
    })
      .setProtectedHeader({alg: 'ES384', typ: 'ap2+payment-receipt+jwt'})
      .sign(es384.privateKey);
    await expect(
      PaymentReceiptMandate.verifyJws(badReceipt, es384.publicKey, {
        expectedAudience: 'https://mcp-x.example',
        expectedIssuer: 'https://pay.getonlane.com/.well-known/lane-processor.json',
        now: () => now,
      }),
    ).rejects.toThrow();
  });

  it('rejects a forged disclosure, a duplicate disclosure, a stripped disclosure, and a key-binding JWT for another audience', async () => {
    const {wallet, token, dEmail, now} = await signed();
    const options = {typ: 'ap2+payment+jwt', expectedAudience: 'https://mcp-x.example', now: () => now};
    const parts = token.split('~');
    const kb = parts[parts.length - 1]!;

    const forged = createDisclosure('email', 'evil@example.com');
    await expect(verifySdJwtMandate(`${parts[0]}~${forged.encoded}~${kb}`, wallet.publicKey, options)).rejects.toThrow(
      /not committed/,
    );
    await expect(
      verifySdJwtMandate(`${parts[0]}~${dEmail.encoded}~${dEmail.encoded}~${kb}`, wallet.publicKey, options),
    ).rejects.toThrow(/duplicate/);
    await expect(verifySdJwtMandate(`${parts[0]}~${kb}`, wallet.publicKey, options)).rejects.toThrow(/sd_hash mismatch/);

    const other = await signed({kbAud: 'https://other.example'});
    await expect(verifySdJwtMandate(other.token, other.wallet.publicKey, options)).rejects.toThrow(Ap2CryptoError);
  });

  it('rejects a key-binding JWT when the mandate carries no cnf.jwk', async () => {
    const wallet = await generateLaneKeyPair({kid: 'wallet-no-cnf'});
    const holder = await generateLaneKeyPair({kid: 'holder-no-cnf'});
    const now = Math.floor(Date.now() / 1000);
    const dEmail = createDisclosure('email', 'real@example.com');
    const token = await signSdJwtMandate({
      signingKey: wallet,
      typ: 'ap2+payment+jwt',
      payload: {aud: 'https://mcp-x.example', iat: now, exp: now + 300},
      disclosures: [dEmail],
      holderKey: {privateKey: holder.privateKey, aud: 'https://mcp-x.example', iat: now},
    });
    await expect(
      verifySdJwtMandate(token, wallet.publicKey, {expectedAudience: 'https://mcp-x.example', now: () => now}),
    ).rejects.toThrow(/cnf\.jwk/);
  });

  it.each([
    ['ES384', async () => generateKeyPair('ES384', {extractable: true})],
    ['HS256', async () => {
      const secret = createSecretKey(randomBytes(32));
      return {publicKey: secret, privateKey: secret};
    }],
  ] as const)('refuses a key-binding JWT signed with %s, which is not an allowed signing alg', async (alg, holderKeys) => {
    const wallet = await generateLaneKeyPair({kid: 'wallet-alg'});
    const holder = await holderKeys();
    const now = Math.floor(Date.now() / 1000);
    const dEmail = createDisclosure('email', 'real@example.com');
    const token = await signSdJwtMandate({
      signingKey: wallet,
      typ: 'ap2+payment+jwt',
      payload: {aud: 'https://mcp-x.example', iat: now, exp: now + 300, cnf: {jwk: await exportJWK(holder.publicKey)}},
      disclosures: [dEmail],
      holderKey: {privateKey: holder.privateKey, aud: 'https://mcp-x.example', alg, iat: now},
    });
    await expect(
      verifySdJwtMandate(token, wallet.publicKey, {expectedAudience: 'https://mcp-x.example', now: () => now}),
    ).rejects.toThrow(Ap2CryptoError);
  });
});
