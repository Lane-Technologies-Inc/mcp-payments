import {createSecretKey, randomBytes} from 'node:crypto';
import {exportJWK, generateKeyPair, jwtVerify, SignJWT} from 'jose';
import {describe, expect, it} from 'vitest';
import {Ap2CryptoError} from './crypto.js';
import {exportPublicJwks, generateLaneKeyPair} from './crypto.js';
import {verifySdJwtMandate} from './sd-jwt.js';
import {AP2Mandate} from '../mandates/mandate.js';
import {OrderConfirmationMandate, PaymentReceiptMandate} from '../mandates/receipts.js';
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

  it('generates working ES256, EdDSA (Ed25519), and RS256 key pairs and rejects algorithms outside ALLOWED_SIG_ALGS', async () => {
    const ed = await generateLaneKeyPair({alg: 'EdDSA', kid: 'sig-ed'});
    expect(ed.alg).toBe('EdDSA');
    const edJwks = await exportPublicJwks(ed);
    expect(edJwks.keys[0]).toMatchObject({kid: 'sig-ed', alg: 'EdDSA', kty: 'OKP', crv: 'Ed25519'});
    const edJws = await new SignJWT({sub: 'ok'}).setProtectedHeader({alg: 'EdDSA', kid: ed.kid}).sign(ed.privateKey);
    expect((await jwtVerify(edJws, ed.publicKey, {algorithms: ['EdDSA']})).payload.sub).toBe('ok');

    const rsa = await generateLaneKeyPair({alg: 'RS256', kid: 'sig-rs'});
    expect(rsa.alg).toBe('RS256');
    const rsaJwks = await exportPublicJwks(rsa);
    expect(rsaJwks.keys[0]).toMatchObject({kid: 'sig-rs', alg: 'RS256', kty: 'RSA'});

    for (const bad of ['HS256', 'ES384', 'none', '']) {
      await expect(generateLaneKeyPair({alg: bad})).rejects.toThrow(RangeError);
    }
  });
});

describe('AP2Mandate.verify and OrderConfirmationMandate.verifyJws exp and iss checks', () => {
  it('requires exp and non-empty iss on AP2Mandate.verify by default, supports requireExp: false, and checks expectedIssuer', async () => {
    const key = await generateLaneKeyPair({kid: 'm-exp'});
    const now = 1_796_587_200;
    const sign = (payload: Record<string, unknown>) =>
      new SignJWT(payload).setProtectedHeader({alg: 'ES256', kid: key.kid, typ: 'ap2+test+jwt'}).sign(key.privateKey);

    const valid = await sign({iss: 'https://shop.example/mcp', iat: now, exp: now + 300});
    const verified = await AP2Mandate.verify(valid, key.publicKey, {
      expectedTyp: 'ap2+test+jwt',
      expectedIssuer: 'https://shop.example/mcp',
      now: () => now,
    });
    expect(verified.claims.iss).toBe('https://shop.example/mcp');

    const noExp = await sign({iss: 'https://shop.example/mcp', iat: now});
    await expect(AP2Mandate.verify(noExp, key.publicKey, {expectedTyp: 'ap2+test+jwt', now: () => now})).rejects.toThrow(/exp/);
    await expect(
      AP2Mandate.verify(noExp, key.publicKey, {expectedTyp: 'ap2+test+jwt', requireExp: false, now: () => now}),
    ).resolves.toMatchObject({claims: {iss: 'https://shop.example/mcp'}});

    const expired = await sign({iss: 'https://shop.example/mcp', iat: now - 600, exp: now - 10});
    await expect(AP2Mandate.verify(expired, key.publicKey, {expectedTyp: 'ap2+test+jwt', now: () => now})).rejects.toThrow();

    const noIss = await sign({iat: now, exp: now + 300});
    await expect(AP2Mandate.verify(noIss, key.publicKey, {expectedTyp: 'ap2+test+jwt', now: () => now})).rejects.toThrow(/iss/);

    const blankIss = await sign({iss: '   ', iat: now, exp: now + 300});
    await expect(AP2Mandate.verify(blankIss, key.publicKey, {expectedTyp: 'ap2+test+jwt', now: () => now})).rejects.toThrow(/iss/);

    await expect(
      AP2Mandate.verify(valid, key.publicKey, {
        expectedTyp: 'ap2+test+jwt',
        expectedIssuer: 'https://other.example/mcp',
        now: () => now,
      }),
    ).rejects.toThrow(/iss/);
  });

  it('verifies iss and exp on OrderConfirmationMandate.verifyJws and enforces requireExp when requested', async () => {
    const key = await generateLaneKeyPair({kid: 'oc-1'});
    const now = 1_796_587_200;
    const base = {
      vct: 'ap2.order_confirmation.1',
      iss: 'https://shop.example/mcp',
      iat: now,
      checkout_id: 'chk_oc_1',
      order_id: 'ord_oc_1',
      cart_hash: `sha256:${'a'.repeat(64)}`,
      payment_mandate_id: 'pm_oc_1',
    };
    const sign = (payload: Record<string, unknown>) =>
      new SignJWT(payload)
        .setProtectedHeader({alg: 'ES256', kid: key.kid, typ: 'ap2+order+jwt'})
        .sign(key.privateKey);

    const permanent = await sign(base);
    const verified = await OrderConfirmationMandate.verifyJws(permanent, key.publicKey, {
      expectedIssuer: 'https://shop.example/mcp',
      now: () => now,
    });
    expect(verified.order_id).toBe('ord_oc_1');

    await expect(
      OrderConfirmationMandate.verifyJws(permanent, key.publicKey, {
        expectedIssuer: 'https://other.example/mcp',
        now: () => now,
      }),
    ).rejects.toThrow(/iss/);

    await expect(
      OrderConfirmationMandate.verifyJws(permanent, key.publicKey, {requireExp: true, now: () => now}),
    ).rejects.toThrow(/exp/);

    const expired = await sign({...base, exp: now - 10});
    await expect(OrderConfirmationMandate.verifyJws(expired, key.publicKey, {now: () => now})).rejects.toThrow();

    const withExp = await sign({...base, exp: now + 300});
    expect((await OrderConfirmationMandate.verifyJws(withExp, key.publicKey, {requireExp: true, now: () => now})).order_id).toBe('ord_oc_1');

    const {iss: _iss, ...missingIss} = base;
    await expect(OrderConfirmationMandate.verifyJws(await sign(missingIss), key.publicKey, {now: () => now})).rejects.toThrow(/iss/);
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
    const dEmail = await createDisclosure('email', 'real@example.com');
    const dPayment = await createDisclosure('payment_details', {type: 'network_token'});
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
    const overwriteSub = await createDisclosure('sub', 'attacker');
    const protoDisclosure = await createDisclosure('__proto__', {polluted: true});
    const dupA = await createDisclosure('email', 'a@example.com');
    const dupB = await createDisclosure('email', 'b@example.com');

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

    const forged = await createDisclosure('email', 'evil@example.com');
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
    const dEmail = await createDisclosure('email', 'real@example.com');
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
    const dEmail = await createDisclosure('email', 'real@example.com');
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
