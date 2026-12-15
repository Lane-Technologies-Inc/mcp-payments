import type {LaneKeyPair, SignerConfig} from '../src/signing.js';

const WEB_CRYPTO: Record<SignerConfig['alg'], AlgorithmIdentifier | EcdsaParams | RsaPssParams> = {
  ES256: {name: 'ECDSA', hash: 'SHA-256'} as EcdsaParams,
  EdDSA: {name: 'Ed25519'},
  RS256: {name: 'RSASSA-PKCS1-v1_5'},
};

export const HOOK_JWKS_URI = new URL('https://shop.example/.well-known/lane-sig-jwks.json');

/**
 * A signing hook shaped like a KMS: it holds no key in the SDK, signs the bytes it gets with WebCrypto and answers
 * the raw signature. `seen` keeps each signing input.
 */
export function webCryptoHook(
  key: LaneKeyPair,
  options: {alg?: SignerConfig['alg']; signingJwksUri?: URL} = {},
): SignerConfig & {seen: Uint8Array[]} {
  const alg = options.alg ?? 'ES256';
  const seen: Uint8Array[] = [];
  return {
    kid: key.kid,
    alg,
    signingJwksUri: options.signingJwksUri ?? HOOK_JWKS_URI,
    seen,
    async sign(data: Uint8Array): Promise<Uint8Array> {
      seen.push(data);
      return new Uint8Array(await crypto.subtle.sign(WEB_CRYPTO[alg], key.privateKey as CryptoKey, data as Uint8Array<ArrayBuffer>));
    },
  };
}
