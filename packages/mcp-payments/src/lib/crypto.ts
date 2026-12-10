/**
 * @file Mandate cryptography primitives: `Ap2CryptoError`, key types, JWS decoders, key pair generation, public JWKS
 * export and verifier key resolution. Part of the `lib` leaf.
 */

import {randomBytes} from 'node:crypto';
import {
  createLocalJWKSet,
  createRemoteJWKSet,
  customFetch,
  decodeJwt,
  decodeProtectedHeader,
  exportJWK,
  generateKeyPair,
  importJWK,
  type CryptoKey,
  type JSONWebKeySet,
  type JWK,
  type JWTVerifyGetKey,
  type KeyObject,
} from 'jose';
import {DEFAULT_SIG_ALG, LANE_USER_AGENT} from '../definitions.js';
import {assertLaneUrl} from './common.js';

/**
 * An error of a key, JWKS, SD-JWT or processor key check. It holds only a message and an optional `cause`.
 */
export class Ap2CryptoError extends Error {
  constructor(message: string, options?: {cause?: unknown}) {
    super(message, options);
    this.name = 'Ap2CryptoError';
  }
}

/** A jose key in local form: a WebCrypto `CryptoKey` or a Node `KeyObject`. */
export type LaneCryptoKey = CryptoKey | KeyObject;

/** A single EC/RSA keypair with its published `kid`. */
export type LaneKeyPair = {
  kid: string;
  publicKey: LaneCryptoKey;
  privateKey: LaneCryptoKey;
  /** JWS alg (e.g. `ES256`). */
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

/** Decodes the payload of a compact JWS string without signature re-verification (use only on already-verified/trusted stored JWS). */
export function decodeJwtPayload<T extends Record<string, unknown> = Record<string, unknown>>(jws: string): T {
  return decodeJwt(jws) as unknown as T;
}

/** Decodes the protected header (`typ`, `kid`, `alg`) of a compact JWS string. */
export function decodeJwtHeader(jws: string): {typ?: string; kid?: string; alg?: string} {
  const header = decodeProtectedHeader(jws);
  return {
    ...(typeof header.typ === 'string' ? {typ: header.typ} : {}),
    ...(typeof header.kid === 'string' ? {kid: header.kid} : {}),
    ...(typeof header.alg === 'string' ? {alg: header.alg} : {}),
  };
}

/**
 * Answers `keys` as a list. Throws a `RangeError` for an empty list and a `TypeError` for a key pair with no
 * non-empty `kid`; `label` names the keys in the message.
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
 * Generates an extractable EC P-256 signing keypair (`ES256` by default) for self-managed keys
 * mandate signing and the merchant-published signing JWKS.
 */
export async function generateLaneKeyPair(options?: {kid?: string; alg?: string}): Promise<LaneKeyPair> {
  const alg = options?.alg ?? DEFAULT_SIG_ALG;
  const {publicKey, privateKey} = await generateKeyPair(alg, {extractable: true, crv: 'P-256'});
  const kid = options?.kid ?? `sig_${randomBytes(8).toString('hex')}`;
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
 * Exports a public-only RFC 7517 signing JWKS document (`use: "sig"`, `key_ops: ["verify"]`,
 * zero private key fields). Refuses two keys that share a `kid`.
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
