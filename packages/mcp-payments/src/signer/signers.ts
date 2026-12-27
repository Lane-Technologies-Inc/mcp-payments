/**
 * @file The ways to sign the mandates and charge receipts of a merchant, with its own keys, its own hook or Lane.
 */

import {base64url} from 'jose';
import {ALLOWED_SIG_ALGS} from '../definitions.js';
import {assertLaneUrl, safeScheme} from '../lib/common.js';
import {Ap2CryptoError, normalizeKeyPairs, type LaneKeyPair} from '../lib/crypto.js';
import {CartMandate} from '../mandates/cart-mandate.js';
import {signJws, type Signable} from '../mandates/mandate.js';
import {ChargeReceipt, DeliveryAttestationMandate, OrderConfirmationMandate} from '../mandates/receipts.js';
import {LanePaymentsError, answerOf, type ProcessorClients} from '../transport/connect.js';
import type {Provider} from '../transport/providers.js';
import {jsonObject, mandateKindCodec, type SignableMandateKind} from '../lib/proto.js';

/** Signs the mandates and the charge receipts of one merchant. */
export type Signer = {
  /** `self_managed` when the merchant holds the key, `managed` when Lane holds it. */
  readonly mode: 'self_managed' | 'managed';
  /** Answers the URL of the key set that verifies the JWS, or `undefined` while Lane's signer does not know it. */
  signingJwksUri(): URL | undefined;
  /** Answers the compact JWS of `signable.toJwtClaims()` with the `typ` `signable.jwtType`, or throws. */
  sign(signable: Signable): Promise<string>;
};

/**
 * Answers the `Signer` of `signingKeys`, whose first pair signs. The merchant serves the key set at `signingJwksUri`.
 * Throws `RangeError` for an empty key list, and `TypeError` for a key pair with no `kid` or a URL that is not https or
 * http on localhost.
 */
export function keySigner(signingKeys: LaneKeyPair | readonly LaneKeyPair[], signingJwksUri: URL): Signer {
  const keys = normalizeKeyPairs(signingKeys, 'signingKeys');
  const uri = assertLaneUrl('signingJwksUri', signingJwksUri);
  return {mode: 'self_managed', signingJwksUri: () => uri, sign: (signable) => signJws(keys, signable)};
}

/**
 * The merchant's own way to sign, for a key that the SDK never holds, such as a key in a KMS or an HSM. Lane prepares
 * the claims, and the SDK refuses claims that do not match the merchant's call before the hook signs. The SDK calls
 * `sign` with the ASCII bytes of `BASE64URL(header) || '.' || BASE64URL(payload)`, whose header is `{alg, kid, typ}`.
 * `sign` answers the raw signature over those bytes. For `ES256` that is the 64 bytes of `R || S`, not DER. For an
 * Ed25519 `EdDSA` key it is 64 bytes, and for `RS256` it is the RSASSA-PKCS1-v1_5 signature.
 */
export type SignerConfig = {
  /** The `kid` of the public key in the key set at `signingJwksUri`. */
  kid: string;
  /** The JWS algorithm of the key. */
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
 * Answers the `Signer` over the hook `config`. Throws `RangeError` for an `alg` outside `ALLOWED_SIG_ALGS`, and
 * `TypeError` for any other malformed field. Each `sign` rejects with `Ap2CryptoError` when the hook answers no
 * `Uint8Array`, or one whose length no signature of `alg` has.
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

function merchantJwksOf(provider: Provider, merchantId: string | undefined): URL | undefined {
  const template = provider.keys?.merchantJwksUrl;
  return merchantId && template ? new URL(template.replace('{merchant_id}', encodeURIComponent(merchantId))) : undefined;
}

function allowedJwksOrigins(provider: Provider, configured?: URL): ReadonlySet<string> {
  const origins = new Set<string>();
  for (const raw of [provider.baseUrl, provider.keys?.jwksUrl, provider.keys?.merchantJwksUrl]) {
    const parsed = raw ? URL.parse(raw) : null;
    if (parsed) origins.add(parsed.origin);
  }
  if (configured) origins.add(configured.origin);
  return origins;
}

/**
 * Answers a `Signer` that asks the host of `provider` to sign through `rpc.mandateSigning.signMandate`. Its key set URL
 * is `signingJwksUri`, else the one that `provider` publishes for `merchantId`, until the processor answers a signature
 * with a URL on one of the provider's origins, which replaces it.
 */
export function managedSigner(options: {
  rpc: {mandateSigning: Pick<ProcessorClients['mandateSigning'], 'signMandate'>};
  provider: Provider;
  merchantId?: string;
  signingJwksUri?: URL;
}): Signer {
  let jwksUri =
    options.signingJwksUri !== undefined ? assertLaneUrl('signingJwksUri', options.signingJwksUri) : merchantJwksOf(options.provider, options.merchantId?.trim());
  const origins = allowedJwksOrigins(options.provider, jwksUri);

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
      if (!signed.jws) throw new LanePaymentsError(502, `the processor answered an empty jws for a ${kind} mandate`, undefined, {code: 'internal'});
      if (signed.signingJwksUrl !== undefined) {
        const named = URL.parse(signed.signingJwksUrl);
        if (!named || !safeScheme(named) || named.username !== '' || named.password !== '' || named.search !== '' || named.hash !== '') {
          throw new LanePaymentsError(
            502,
            'the processor answered a signing_jwks_url that is not a valid https URL',
            undefined,
            {code: 'internal'},
          );
        }
        if (!origins.has(named.origin)) {
          throw new LanePaymentsError(
            502,
            'the processor answered a signing_jwks_url outside the provider origins',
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
