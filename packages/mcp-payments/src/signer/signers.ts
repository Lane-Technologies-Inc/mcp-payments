/**
 * @file Merchant mandate signers: `Signer`, `SignerConfig`, `keySigner`, `hookSigner` and `managedSigner`.
 */

import {base64url} from 'jose';
import {ALLOWED_SIG_ALGS} from '../definitions.js';
import {assertLaneUrl, safeScheme} from '../lib/common.js';
import {Ap2CryptoError, normalizeKeyPairs, type LaneKeyPair} from '../lib/crypto.js';
import {CartMandate} from '../mandates/cart-mandate.js';
import {signJws, type Signable} from '../mandates/mandate.js';
import {ChargeReceipt, DeliveryAttestationMandate, OrderConfirmationMandate} from '../mandates/receipts.js';
import {LaneManagedApiError, answerOf, type ProcessorClients} from '../transport/connect.js';
import type {Provider} from '../transport/providers.js';
import {jsonObject, mandateKindCodec, type SignableMandateKind} from '../lib/proto.js';

/**
 * Signs the mandates and the charge receipts of one merchant. The SDK has three implementations: `keySigner` signs
 * with the merchant's key pairs, `hookSigner` calls the merchant's signing hook, and `managedSigner` asks Lane to
 * sign over HTTPS.
 *
 * An implementation answers a compact JWS of `signable.toJwtClaims()` with the `typ` `signable.jwtType`, or throws.
 */
export type Signer = {
  /** `self_managed` when the merchant holds the key; `managed` when Lane holds it. */
  readonly mode: 'self_managed' | 'managed';
  /** Answers the URL of the key set that verifies the JWS, or `undefined` while Lane's signer does not know it. */
  signingJwksUri(): URL | undefined;
  /** Signs `signable` and answers the compact JWS. */
  sign(signable: Signable): Promise<string>;
};

/**
 * Answers the `Signer` of `signingKeys`, whose first pair signs, with the key set that the merchant serves at
 * `signingJwksUri`. Throws `RangeError` for an empty key list, and `TypeError` for a key pair with no `kid` or a URL
 * that is not https or http on localhost.
 */
export function keySigner(signingKeys: LaneKeyPair | readonly LaneKeyPair[], signingJwksUri: URL): Signer {
  const keys = normalizeKeyPairs(signingKeys, 'signingKeys');
  const uri = assertLaneUrl('signingJwksUri', signingJwksUri);
  return {mode: 'self_managed', signingJwksUri: () => uri, sign: (signable) => signJws(keys, signable)};
}

/**
 * The merchant's own way to sign, for a key that the SDK never holds, such as a key in a KMS or an HSM. Lane prepares
 * the claims of each mandate and charge receipt; the SDK checks them against the call that the merchant made and
 * refuses a mismatch before the hook signs. The SDK builds the protected header `{alg, kid, typ}` and calls `sign`
 * with the JWS signing input: the ASCII bytes of `BASE64URL(header) || '.' || BASE64URL(payload)`. `sign` answers the
 * raw JWS signature over those bytes: `R || S` (64 bytes) for `ES256`, not DER; 64 bytes for an Ed25519 `EdDSA` key;
 * the RSASSA-PKCS1-v1_5 signature for `RS256`. The hook cannot change what is signed or where the SDK sends it.
 */
export type SignerConfig = {
  /** The `kid` of the public key in the key set at `signingJwksUri`. */
  kid: string;
  /** The JWS algorithm of the key: `ES256`, `EdDSA` or `RS256`. */
  alg: (typeof ALLOWED_SIG_ALGS)[number];
  /** The public https URL where the merchant serves the key set that holds `kid`. */
  signingJwksUri: URL;
  /** Signs the JWS signing input and answers the raw signature. */
  sign(signingInput: Uint8Array): Promise<Uint8Array>;
};

const SIGNATURE_BYTES: Record<SignerConfig['alg'], (n: number) => boolean> = {
  ES256: (n) => n === 64,
  EdDSA: (n) => n === 64 || n === 114,
  RS256: (n) => n >= 256,
};

const encoder = new TextEncoder();
const segment = (value: unknown): string => base64url.encode(JSON.stringify(value));

/**
 * Answers the `Signer` over the hook `config`. Throws `TypeError` for a hook with no `sign` function, a blank `kid`,
 * or a `signingJwksUri` that is not a `URL` on https (or http on localhost), and `RangeError` for an `alg` outside
 * `ALLOWED_SIG_ALGS`. Each `sign` rejects with `Ap2CryptoError` when the hook answers no `Uint8Array`, or one whose
 * length no signature of `alg` has.
 */
export function hookSigner(config: SignerConfig): Signer {
  if (typeof config?.sign !== 'function') throw new TypeError('createLanePayments: `signer.sign` must be a function');
  if (typeof config.kid !== 'string' || config.kid.trim() === '') {
    throw new TypeError('createLanePayments: `signer.kid` must be a non-empty string');
  }
  if (!ALLOWED_SIG_ALGS.includes(config.alg)) {
    throw new RangeError(`createLanePayments: \`signer.alg\` must be one of ${ALLOWED_SIG_ALGS.join(', ')}`);
  }
  const uri = assertLaneUrl('signer.signingJwksUri', config.signingJwksUri);
  const {kid, alg} = config;
  const sign = config.sign.bind(config);
  return {
    mode: 'self_managed',
    signingJwksUri: () => uri,
    async sign(signable) {
      const input = `${segment({alg, kid, typ: signable.jwtType})}.${segment(signable.toJwtClaims())}`;
      const signature: unknown = await sign(encoder.encode(input));
      if (!(signature instanceof Uint8Array) || !SIGNATURE_BYTES[alg](signature.length)) {
        throw new Ap2CryptoError(`signer.sign must answer the raw ${alg} signature as a Uint8Array`);
      }
      return `${input}.${base64url.encode(signature)}`;
    },
  };
}

const KINDS = [
  [CartMandate, 'cart'],
  [ChargeReceipt, 'charge_receipt'],
  [OrderConfirmationMandate, 'order_confirmation'],
  [DeliveryAttestationMandate, 'delivery_attestation'],
] as const satisfies readonly (readonly [unknown, SignableMandateKind])[];

/** Answers the key set of `merchantId` that `provider` publishes, or `undefined` when it publishes none. */
function merchantJwksOf(provider: Provider, merchantId: string | undefined): URL | undefined {
  const template = provider.keys?.merchantJwksUrl;
  return merchantId && template ? new URL(template.replace('{merchant_id}', encodeURIComponent(merchantId))) : undefined;
}

/**
 * Answers a thin `Signer` that asks the host of `provider` to sign through `rpc.mandateSigning.signMandate`. Its key set
 * URL is `signingJwksUri`, else the merchant key set that the provider publishes for `merchantId`, else the one that the
 * processor answers with its first signature.
 */
export function managedSigner(options: {
  rpc: {mandateSigning: Pick<ProcessorClients['mandateSigning'], 'signMandate'>};
  provider: Provider;
  merchantId?: string;
  signingJwksUri?: URL;
}): Signer {
  let jwksUri =
    options.signingJwksUri !== undefined ? assertLaneUrl('signingJwksUri', options.signingJwksUri) : merchantJwksOf(options.provider, options.merchantId?.trim());

  return {
    mode: 'managed',
    signingJwksUri: () => jwksUri,
    async sign(signable: Signable): Promise<string> {
      const kind = KINDS.find(([type]) => signable instanceof type)?.[1];
      if (!kind) {
        throw new TypeError(`the managed signer does not sign a "${signable.jwtType}" JWS; pass \`signingKeys\` or \`signer\` to createLanePayments`);
      }
      const res = await options.rpc.mandateSigning.signMandate({
        kind: mandateKindCodec.toProto(kind),
        claims: jsonObject(signable.toJwtClaims() as Record<string, unknown>, 'claims'),
      });
      const signed = answerOf(res.outcome).value;
      if (!signed.jws) throw new LaneManagedApiError(502, `the processor answered an empty jws for a ${kind} mandate`, undefined, {code: 'internal'});
      if (signed.signingJwksUrl !== undefined) {
        const named = URL.parse(signed.signingJwksUrl);
        if (!named || !safeScheme(named) || named.username !== '' || named.password !== '') {
          throw new LaneManagedApiError(
            502,
            'the processor answered a signing_jwks_url that is not a valid https URL',
            undefined,
            {code: 'internal'},
          );
        }
        jwksUri = named;
      }
      return signed.jws;
    },
  };
}
