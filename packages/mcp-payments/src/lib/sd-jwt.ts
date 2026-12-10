/**
 * @file SD-JWT (RFC 9901) decode and verify helpers for AP2 mandates. Part of the `lib` leaf.
 */

import {decodeJwt, jwtVerify, type JWK, type JWTPayload, type JWTVerifyGetKey} from 'jose';
import {ALLOWED_SIG_ALGS} from '../definitions.js';
import {base64urlSha256} from './common.js';
import {Ap2CryptoError, type LaneCryptoKey} from './crypto.js';

const FORBIDDEN_DISCLOSURE_CLAIMS = new Set(['_sd', '...', '_sd_alg', '__proto__', 'constructor', 'prototype']);

function decodeDisclosure(encoded: string): [string, string, unknown] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch (err) {
    throw new Ap2CryptoError('malformed base64url SD-JWT disclosure', {cause: err});
  }
  if (!Array.isArray(parsed) || parsed.length !== 3 || typeof parsed[0] !== 'string' || typeof parsed[1] !== 'string') {
    throw new Ap2CryptoError('invalid SD-JWT disclosure tuple');
  }
  return [parsed[0], parsed[1], parsed[2]];
}

/** Decodes the claims of a compact JWS or an SD-JWT with its disclosures applied, without a signature check. */
export function decodeSdJwtClaims(token: string): Record<string, unknown> {
  const parts = token.trim().split('~');
  const claims: Record<string, unknown> = {...decodeJwt(parts[0]!)};
  for (const raw of parts.slice(1, -1).filter((d) => d.length > 0)) {
    const [, claimName, value] = decodeDisclosure(raw);
    if (FORBIDDEN_DISCLOSURE_CLAIMS.has(claimName)) {
      throw new Ap2CryptoError(`reserved SD-JWT disclosure claim name: ${claimName}`);
    }
    if (!Object.hasOwn(claims, claimName)) {
      claims[claimName] = value;
    }
  }
  return claims;
}

/** The answer of `verifySdJwtMandate`: the claims after the signature and disclosure checks pass. */
export type VerifiedSdJwtMandate = {
  /** The signed claims merged with every disclosed claim. */
  payload: Record<string, unknown>;
  disclosedClaims: Record<string, unknown>;
};

async function verifyKeyBinding(
  kbJwt: string,
  cnf: unknown,
  options: {expectedAudience?: string; currentDate: Date; ignoreTimes: boolean},
): Promise<JWTPayload> {
  const jwk = (cnf as {jwk?: JWK} | undefined)?.jwk;
  if (!jwk || typeof jwk !== 'object') {
    throw new Ap2CryptoError('SD-JWT mandate with KB-JWT is missing holder confirmation key cnf.jwk');
  }
  try {
    const {payload} = await jwtVerify(kbJwt, jwk, {
      typ: 'kb+jwt',
      algorithms: [...ALLOWED_SIG_ALGS],
      ...(options.expectedAudience ? {audience: options.expectedAudience} : {}),
      currentDate: options.currentDate,
      ...(options.ignoreTimes ? {clockTolerance: Infinity} : {}),
    });
    return payload;
  } catch (err) {
    throw new Ap2CryptoError('SD-JWT key-binding JWT verification failed', {cause: err});
  }
}

/**
 * Verifies an AP2 mandate issued as a compact JWS or as an RFC 9901 SD-JWT (`<jws>~<d1>~...~[<kb_jwt>]`).
 * For an SD-JWT it checks `_sd_alg`, that every disclosure digest is committed in `_sd` once, and any
 * trailing `kb+jwt` (`aud`, `sd_hash`, freshness) against `cnf.jwk`. `ignoreTimes` skips every time check (`exp`,
 * `nbf` and the freshness of the `kb+jwt`) and keeps the signature, structure and holder binding checks: it proves a
 * token authentic, never valid now.
 */
export async function verifySdJwtMandate(
  token: string,
  verifyKey: LaneCryptoKey | JWTVerifyGetKey,
  options: {
    typ?: string;
    expectedAudience?: string;
    /** The audience of a trailing `kb+jwt`; defaults to `expectedAudience`. */
    kbAudience?: string;
    now?: () => number;
    maxKbAgeSeconds?: number;
    ignoreTimes?: boolean;
  } = {},
): Promise<VerifiedSdJwtMandate> {
  const trimmed = typeof token === 'string' ? token.trim() : '';
  if (!trimmed) throw new Ap2CryptoError('empty AP2 mandate token');
  const nowSec = options.now ? options.now() : Math.floor(Date.now() / 1000);
  const currentDate = new Date(nowSec * 1000);
  const parts = trimmed.split('~');
  const issuerJwt = parts[0]!;
  const {payload} = await jwtVerify(issuerJwt, verifyKey as LaneCryptoKey, {
    algorithms: [...ALLOWED_SIG_ALGS],
    ...(options.typ ? {typ: options.typ} : {}),
    ...(options.expectedAudience ? {audience: options.expectedAudience} : {}),
    currentDate,
    ...(options.ignoreTimes ? {clockTolerance: Infinity} : {}),
  });
  if (parts.length === 1) {
    if (payload.cnf !== undefined) {
      throw new Ap2CryptoError('SD-JWT mandate with holder confirmation key cnf requires a key-binding JWT');
    }
    return {payload: {...payload}, disclosedClaims: {}};
  }

  if ((payload._sd_alg ?? 'sha-256') !== 'sha-256') {
    throw new Ap2CryptoError(`unsupported _sd_alg: ${String(payload._sd_alg)}`);
  }
  const committed = new Set(Array.isArray(payload._sd) ? payload._sd.filter((x): x is string => typeof x === 'string') : []);
  const seen = new Set<string>();
  const rawDisclosures = parts.slice(1, -1);
  if (rawDisclosures.some((d) => d.length === 0)) {
    throw new Ap2CryptoError('empty SD-JWT disclosure segment');
  }
  const disclosedClaims: Record<string, unknown> = {};
  for (const raw of rawDisclosures) {
    const digest = base64urlSha256(raw);
    if (!committed.has(digest)) throw new Ap2CryptoError('SD-JWT disclosure digest not committed in mandate _sd array');
    if (seen.has(digest)) throw new Ap2CryptoError('duplicate SD-JWT disclosure');
    seen.add(digest);
    const [, claimName, value] = decodeDisclosure(raw);
    if (FORBIDDEN_DISCLOSURE_CLAIMS.has(claimName)) {
      throw new Ap2CryptoError(`reserved SD-JWT disclosure claim name: ${claimName}`);
    }
    if (Object.hasOwn(payload, claimName)) {
      throw new Ap2CryptoError(`SD-JWT disclosure collides with signed claim: ${claimName}`);
    }
    if (Object.hasOwn(disclosedClaims, claimName)) {
      throw new Ap2CryptoError(`duplicate SD-JWT disclosed claim: ${claimName}`);
    }
    disclosedClaims[claimName] = value;
  }

  const kbJwt = parts[parts.length - 1]!;
  if (kbJwt.length === 0) {
    if (payload.cnf !== undefined) {
      throw new Ap2CryptoError('SD-JWT mandate with holder confirmation key cnf requires a key-binding JWT');
    }
  } else {
    const kbAudience = options.kbAudience ?? options.expectedAudience;
    const kb = await verifyKeyBinding(kbJwt, payload.cnf, {
      ...(kbAudience ? {expectedAudience: kbAudience} : {}),
      currentDate,
      ignoreTimes: options.ignoreTimes === true,
    });
    const sdPrefix = trimmed.slice(0, trimmed.lastIndexOf('~') + 1);
    if (kb.sd_hash !== base64urlSha256(sdPrefix)) {
      throw new Ap2CryptoError('KB-JWT sd_hash mismatch');
    }
    if (typeof kb.iat !== 'number' || !Number.isFinite(kb.iat) || (!options.ignoreTimes && Math.abs(nowSec - kb.iat) > (options.maxKbAgeSeconds ?? 600))) {
      throw new Ap2CryptoError('KB-JWT iat outside allowed freshness window');
    }
  }
  return {payload: {...payload, ...disclosedClaims}, disclosedClaims};
}
