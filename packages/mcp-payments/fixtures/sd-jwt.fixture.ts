import {randomBytes} from 'node:crypto';
import {SignJWT} from 'jose';
import {DEFAULT_SIG_ALG} from '../src/definitions.js';
import type {LaneCryptoKey, LaneKeyPair} from '../src/lib/crypto.js';
import {base64urlSha256} from '../src/lib/common.js';
import {PaymentReceiptMandate} from '../src/mandates/receipts.js';

type SdJwtDisclosure = {salt: string; claimName: string; value: unknown; encoded: string; digest: string};

export async function createDisclosure(claimName: string, value: unknown, salt = randomBytes(16).toString('base64url')): Promise<SdJwtDisclosure> {
  const encoded = Buffer.from(JSON.stringify([salt, claimName, value]), 'utf8').toString('base64url');
  return {salt, claimName, value, encoded, digest: await base64urlSha256(encoded)};
}

export async function signSdJwtMandate(input: {
  payload: Record<string, unknown>;
  signingKey: LaneKeyPair;
  typ: string;
  disclosures: readonly SdJwtDisclosure[];
  presentedDisclosures?: readonly SdJwtDisclosure[];
  holderKey?: {privateKey: LaneCryptoKey; aud: string; alg?: string; nonce?: string; iat?: number};
}): Promise<string> {
  const jwt = await new SignJWT({...input.payload, _sd_alg: 'sha-256', _sd: input.disclosures.map((d) => d.digest)})
    .setProtectedHeader({alg: input.signingKey.alg ?? DEFAULT_SIG_ALG, kid: input.signingKey.kid, typ: input.typ})
    .sign(input.signingKey.privateKey);
  const prefix = `${jwt}~${(input.presentedDisclosures ?? input.disclosures).map((d) => `${d.encoded}~`).join('')}`;
  if (!input.holderKey) return prefix;
  const kbJwt = await new SignJWT({sd_hash: await base64urlSha256(prefix), ...(input.holderKey.nonce ? {nonce: input.holderKey.nonce} : {})})
    .setProtectedHeader({alg: input.holderKey.alg ?? DEFAULT_SIG_ALG, typ: 'kb+jwt'})
    .setAudience(input.holderKey.aud)
    .setIssuedAt(input.holderKey.iat ?? Math.floor(Date.now() / 1000))
    .sign(input.holderKey.privateKey);
  return `${prefix}${kbJwt}`;
}

export function signPaymentReceiptJws(
  processorKey: LaneKeyPair,
  mandate: PaymentReceiptMandate | ConstructorParameters<typeof PaymentReceiptMandate>[0],
): Promise<string> {
  return new SignJWT(PaymentReceiptMandate.from(mandate).toJwtClaims())
    .setProtectedHeader({alg: processorKey.alg ?? DEFAULT_SIG_ALG, kid: processorKey.kid, typ: 'ap2+payment-receipt+jwt'})
    .sign(processorKey.privateKey);
}
