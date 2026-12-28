/**
 * @file The keys that sign mandates, with their types, their generation, the export of their public JWKS, and the error
 * of a failed key check.
 */

import {
  createLocalJWKSet,
  createRemoteJWKSet,
  customFetch,
  decodeJwt,
  exportJWK,
  generateKeyPair,
  importJWK,
  type CryptoKey,
  type JSONWebKeySet,
  type JWK,
  type JWTVerifyGetKey,
  type KeyObject,
} from 'jose';
import {ALLOWED_SIG_ALGS, DEFAULT_SIG_ALG, LANE_USER_AGENT} from '../definitions.js';
import {assertLaneUrl} from './common.js';
import {bytesToHex, randomBytesWeb} from './web-crypto.js';

/** An error of a key, JWKS, SD-JWT or processor key check. */
export class Ap2CryptoError extends Error {
  constructor(message: string, options?: {cause?: unknown}) {
    super(message, options);
    this.name = 'Ap2CryptoError';
  }
}

/** A key that jose accepts. */
export type LaneCryptoKey = CryptoKey | KeyObject;

/** One EC or RSA key pair with its published `kid`. */
export type LaneKeyPair = {
  kid: string;
  publicKey: LaneCryptoKey;
  privateKey: LaneCryptoKey;
  /** The JWS `alg`, such as `ES256`. */
  alg?: string;
};

/**
 * Where a verifier gets an issuer public key: a remote JWKS URL with an optional `fetch`, a local JWKS
 * document, or one public key or public JWK. `resolveVerifierKey` turns it into a verification key.
 */
export type LaneIssuerKeySource =
  | {jwksUri: URL; fetchImpl?: typeof fetch}
  | {jwks: JSONWebKeySet}
  | {publicKey: LaneCryptoKey | JWK};

/** Decodes the payload of a compact JWS without a signature check. Use it only on a JWS that was already verified. */
export function decodeJwtPayload<T extends Record<string, unknown> = Record<string, unknown>>(jws: string): T {
  return decodeJwt(jws) as unknown as T;
}

/**
 * Answers `keys` as a list. Throws a `RangeError` for an empty list, and a `TypeError` for a key pair with a blank
 * `kid`. `label` names the keys in the message.
 */
export function normalizeKeyPairs(keys: LaneKeyPair | readonly LaneKeyPair[], label = 'keys'): readonly LaneKeyPair[] {
  const list = Array.isArray(keys) ? keys : [keys];
  if (list.length === 0) throw new RangeError(`${label} must contain at least one keypair`);
  for (const kp of list) {
    if (!kp || typeof kp.kid !== 'string' || kp.kid.trim() === '') {
      throw new TypeError(`${label} keypair must specify a non-empty kid`);
    }
  }
  return list;
}

/**
 * Generates an extractable signing key pair for an algorithm in `ALLOWED_SIG_ALGS` (`ES256` on P-256 by default,
 * `EdDSA` on Ed25519, or `RS256` 2048-bit RSA) for self-managed mandate signing and the merchant's published JWKS.
 */
export async function generateLaneKeyPair(options?: {kid?: string; alg?: string}): Promise<LaneKeyPair> {
  const alg = options?.alg ?? DEFAULT_SIG_ALG;
  if (!(ALLOWED_SIG_ALGS as readonly string[]).includes(alg)) {
    throw new RangeError(`generateLaneKeyPair alg must be one of ${ALLOWED_SIG_ALGS.join(', ')}`);
  }
  const genOptions =
    alg === 'ES256'
      ? {extractable: true, crv: 'P-256'}
      : alg === 'EdDSA'
        ? {extractable: true, crv: 'Ed25519'}
        : {extractable: true, modulusLength: 2048};
  const {publicKey, privateKey} = await generateKeyPair(alg, genOptions);
  const kid = options?.kid ?? `sig_${bytesToHex(randomBytesWeb(8))}`;
  return {kid, publicKey, privateKey, alg};
}

function stripPrivateJwkFields(raw: JWK): JWK {
  const pub = {...raw} as Record<string, unknown>;
  for (const field of ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'priv', 'key_ops', 'ext']) {
    delete pub[field];
  }
  return pub as JWK;
}

/**
 * Exports a public RFC 7517 signing JWKS with `use: "sig"`, `key_ops: ["verify"]` and no private key fields. Throws
 * `Ap2CryptoError` for two keys that share a `kid`.
 */
export async function exportPublicJwks(keys: LaneKeyPair | readonly LaneKeyPair[]): Promise<JSONWebKeySet> {
  const list = normalizeKeyPairs(keys, 'signing');
  const seenKids = new Set<string>();
  const exported: JWK[] = [];
  for (const kp of list) {
    if (seenKids.has(kp.kid)) throw new Ap2CryptoError(`duplicate kid "${kp.kid}" in signing keyset`);
    seenKids.add(kp.kid);
    const pub = stripPrivateJwkFields(await exportJWK(kp.publicKey));
    exported.push({...pub, kid: kp.kid, use: 'sig', key_ops: ['verify'], alg: kp.alg ?? DEFAULT_SIG_ALG});
  }
  return {keys: exported};
}

/**
 * Resolves a `LaneIssuerKeySource` into a jose-compatible verification key or `JWTVerifyGetKey`.
 * Remote JWKS fetches enforce HTTPS (or localhost) and attach `LANE_USER_AGENT`.
 */
export async function resolveVerifierKey(source: LaneIssuerKeySource): Promise<LaneCryptoKey | JWTVerifyGetKey> {
  if ('jwksUri' in source) {
    const url = assertLaneUrl('laneIssuerJwksUri', source.jwksUri);
    const headers = {'user-agent': LANE_USER_AGENT};
    if (source.fetchImpl) {
      return createRemoteJWKSet(url, {
        headers,
        [customFetch]: source.fetchImpl as unknown as typeof fetch,
      });
    }
    return createRemoteJWKSet(url, {headers});
  }
  if ('jwks' in source) {
    return createLocalJWKSet(source.jwks);
  }
  const key = source.publicKey;
  if (typeof key === 'object' && key !== null && 'kty' in key) {
    const imported = await importJWK(key as JWK);
    if (imported instanceof Uint8Array) throw new Ap2CryptoError('symmetric issuer key is not permitted');
    return imported;
  }
  return key as LaneCryptoKey;
}
