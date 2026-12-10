/**
 * @file The base class of every AP2 mandate, its extension and metadata definitions, its link and record types, and
 * `signJws`.
 */

import {createHash, randomUUID} from 'node:crypto';
import {jwtVerify, SignJWT, type JWTVerifyGetKey} from 'jose';
import {ALLOWED_SIG_ALGS, DEFAULT_SIG_ALG, MAX_RECEIPT_METADATA_KEYS} from '../definitions.js';
import {normalizeKeyPairs, type LaneCryptoKey, type LaneKeyPair} from '../lib/crypto.js';
import {normalizeJsonExtensions, stableJson, type JsonExtensions, type JsonValue} from '../lib/json.js';

/**
 * Typed extension definition allowing merchants, processors, or wallets to declare
 * structured JSON data extensions attached to any `AP2Mandate` (or product/cart)
 * and parse/validate them cleanly on client or server.
 */
export type MandateExtensionDefinition<T extends JsonValue = JsonValue> = {
  /** Unique extension namespace key (e.g. `"com.acme.travel/v1"`, `"lane.shipping/v1"`). */
  readonly namespace: string;
  /** Optional short description of the extension. */
  readonly description?: string;
  /** Parses and validates raw JSON extension data into typed value `T`. */
  parse(raw: JsonValue): T;
  /** Optional serializer converting typed value `T` back to canonical JSON (defaults to identity). */
  serialize?(value: T): JsonValue;
};

/** One metadata value: a string, a finite number or a boolean. */
export type ReceiptMetadataValue = string | number | boolean;

/** Flat merchant metadata: at most 50 keys, and no nested value. `normalizeReceiptMetadata` checks it. */
export type ReceiptMetadata = Readonly<Record<string, ReceiptMetadataValue>>;

/**
 * Validates and clones flat receipt metadata (`Record<string, string | number | boolean>`).
 * Rejects nested objects, arrays, non-finite numbers, empty keys, or more than 50 entries.
 */
export function normalizeReceiptMetadata(
  metadata: ReceiptMetadata | undefined,
): ReceiptMetadata | undefined {
  if (metadata === undefined) return undefined;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new TypeError('receipt metadata must be a plain object of primitive values');
  }
  const entries = Object.entries(metadata);
  if (entries.length === 0) return undefined;
  if (entries.length > MAX_RECEIPT_METADATA_KEYS) {
    throw new TypeError(`receipt metadata supports at most ${MAX_RECEIPT_METADATA_KEYS} keys`);
  }
  const out: Record<string, ReceiptMetadataValue> = {};
  for (const [key, val] of entries) {
    const trimmedKey = key.trim();
    if (!trimmedKey) {
      throw new TypeError('receipt metadata keys must be non-empty strings');
    }
    if (
      typeof val !== 'string' &&
      typeof val !== 'boolean' &&
      !(typeof val === 'number' && Number.isFinite(val))
    ) {
      throw new TypeError(`receipt metadata "${trimmedKey}" must be a string, finite number, or boolean`);
    }
    out[trimmedKey] = val;
  }
  return out;
}

/**
 * Answers `definition` with a trimmed `namespace`. Throws `TypeError` when the namespace is blank or `parse` is not a
 * function.
 */
export function defineMandateExtension<T extends JsonValue = JsonValue>(
  definition: MandateExtensionDefinition<T>,
): MandateExtensionDefinition<T> {
  const ns = definition.namespace?.trim();
  if (!ns) {
    throw new TypeError('defineMandateExtension requires a non-empty namespace');
  }
  if (typeof definition.parse !== 'function') {
    throw new TypeError(`extension "${ns}" requires a parse(raw) function`);
  }
  return {
    ...definition,
    namespace: ns,
  };
}

/** Typed cryptographic relationship linking one AP2 mandate to another in the mandate graph. */
export type MandateLinkRel =
  | 'authorizes'
  | 'receipt_for'
  | 'settles'
  | 'reauthorizes'
  | 'confirms'
  | 'attests_delivery_for'
  | 'supersedes'
  | (string & {});

/**
 * One link from a mandate to another mandate or to a checkout: the relation, the target id, and the hash of the
 * target when the link commits to it.
 */
export type MandateLink = {
  rel: MandateLinkRel;
  targetId: string;
  targetHash?: string;
};

/**
 * Lean persisted AP2 mandate record, as Lane stores it on the `mandate:<id>` stream.
 * When `jws` is set, full claims (`extensions`, `typ`, `vct`, and mandate fields) live inside `jws`
 * and are read back with `<MandateClass>.fromJws(record.jws)` or `AP2Mandate.verify(record.jws, key)`.
 */
export type PersistedMandateRecord<TClaims extends Record<string, unknown> = Record<string, unknown>> = {
  id: string;
  kind: string;
  checkoutId?: string;
  jws?: string;
  claims?: Readonly<TClaims>;
  links: readonly MandateLink[];
  /** The time of the record in Unix seconds. The contract form is an `Instant`. */
  createdAt: number;
};

/**
 * The answer of `AP2Mandate.verify`: the JWS, the `typ`, `kid` and `alg` of its header, its claims, its extensions
 * and its links.
 */
export type VerifiedMandateRecord<TClaims extends Record<string, unknown> = Record<string, unknown>> = {
  jws: string;
  jwtType?: string;
  kid?: string;
  alg?: string;
  claims: Readonly<TClaims>;
  extensions?: JsonExtensions;
  links: readonly MandateLink[];
};

/**
 * The fields that every mandate constructor takes: the standard JWT claims, with `iat` and `exp` in Unix seconds, the
 * extensions, the links, an id and a checkout id that replace the derived ones, and a JWS that the mandate already
 * has.
 */
export type AP2MandateBaseInit = {
  /** Optional explicit mandate ID override (otherwise derived per mandate subclass). */
  id?: string;
  /** Optional explicit checkout ID override (otherwise derived from `checkout_id`). */
  checkoutId?: string;
  /** Optional already-signed compact JWS string. */
  jws?: string;
  /** Standard JWT issuer claim (`iss`). */
  iss?: string;
  /** Standard JWT subject claim (`sub`). */
  sub?: string;
  /** Standard JWT audience claim (`aud`). */
  aud?: string | readonly string[];
  /** Standard JWT ID claim (`jti`). */
  jti?: string;
  /** Standard JWT issued-at claim (`iat`, Unix seconds). */
  iat?: number;
  /** Standard JWT expiration claim (`exp`, Unix seconds). */
  exp?: number;
  /** Structured JSON data extensions (validated & committed into `mandateHash`). */
  extensions?: JsonExtensions;
  /** Typed cryptographic links to related mandates (`mandate_links` on the wire). */
  mandate_links?: readonly MandateLink[];
  /** Convenience constructor alias for `mandate_links`. */
  links?: readonly MandateLink[];
};

function dedupeLinks(links: readonly MandateLink[]): MandateLink[] {
  const seen = new Map<string, MandateLink>();
  for (const link of links) {
    const clean: MandateLink = {
      rel: link.rel,
      targetId: link.targetId,
      ...(link.targetHash ? {targetHash: link.targetHash} : {}),
    };
    const key = `${clean.rel}\u0000${clean.targetId}\u0000${clean.targetHash ?? ''}`;
    seen.set(key, clean);
  }
  return [...seen.values()];
}

/**
 * The base of every signed AP2 mandate. A subclass holds the wire fields of one mandate on the instance and names
 * its `kind`, its JWS `typ` and its `vct`. The SDK builds and signs `CartMandate`, `OrderConfirmationMandate` and
 * `DeliveryAttestationMandate`; it reads `PaymentReceiptMandate` from the processor. A
 * merchant can subclass it for a mandate of its own and sign it with `lane.signMandate`.
 *
 * The class gives each mandate the same operations: typed JSON extensions, links to other mandates and
 * `AP2Mandate.verify`. It holds no signer.
 *
 * A subclass must:
 * - put each wire field on the instance as an own property, because `toJwtClaims` signs the own fields;
 * - answer a constant `kind`, `jwtType` and `vct`.
 *
 * `withExtension` and `setExtension` remove the stored `jws`. `linkTo` does not, so call it before `lane.signMandate`.
 */
export abstract class AP2Mandate<TKind extends string = string> {
  /** Extension definitions supported by this mandate class (subclasses may override). */
  static readonly extensionDefinitions: readonly MandateExtensionDefinition<JsonValue>[] = [];

  /** Logical mandate kind (prototype getter — not emitted as a JWT claim). */
  abstract get kind(): TKind;
  /** Compact JWS `typ` header (prototype getter — not emitted as a JWT claim). */
  abstract get jwtType(): string;
  /** Verifiable credential / mandate type claim (`vct`). */
  abstract get vct(): string;

  declare readonly iss?: string;
  declare readonly sub?: string;
  declare readonly aud?: string | readonly string[];
  declare readonly jti?: string;
  declare readonly iat?: number;
  declare readonly exp?: number;

  readonly #explicitId?: string;
  readonly #explicitCheckoutId?: string;
  #fallbackId?: string;
  #extensions: Record<string, JsonValue>;
  #links: MandateLink[];
  #jws?: string;

  /**
   * Sets the JWT claims, the id, the checkout id, the extensions, the links and a JWS from `init`. Throws on an
   * invalid extension.
   */
  constructor(init: AP2MandateBaseInit = {}) {
    if (init.iss !== undefined) (this as {iss?: string}).iss = init.iss;
    if (init.sub !== undefined) (this as {sub?: string}).sub = init.sub;
    if (init.aud !== undefined) (this as {aud?: string | readonly string[]}).aud = init.aud;
    if (init.jti !== undefined) (this as {jti?: string}).jti = init.jti;
    if (init.iat !== undefined) (this as {iat?: number}).iat = init.iat;
    if (init.exp !== undefined) (this as {exp?: number}).exp = init.exp;
    this.#explicitId = init.id?.trim() || undefined;
    this.#explicitCheckoutId = init.checkoutId?.trim() || undefined;
    const normalized = normalizeJsonExtensions(init.extensions, 'mandate extensions');
    this.#extensions = normalized ? {...normalized} : {};
    this.#links = dedupeLinks([...(init.mandate_links ?? []), ...(init.links ?? [])]);
    if (init.jws !== undefined) this.#jws = init.jws;
  }

  protected get explicitId(): string | undefined {
    return this.#explicitId;
  }

  protected get explicitCheckoutId(): string | undefined {
    return this.#explicitCheckoutId;
  }

  /** Stable mandate identifier used for the mandate record and graph linking. */
  get id(): string {
    if (this.#explicitId) return this.#explicitId;
    if (this.jti) return this.jti;
    this.#fallbackId ??= `mnd_${randomUUID().replace(/-/g, '')}`;
    return this.#fallbackId;
  }

  /** Associated checkout identifier for checkout-level DB queries & graph resolution. */
  get checkoutId(): string | undefined {
    return this.#explicitCheckoutId;
  }

  /** Compact JWS string once signed or decoded from a JWS. */
  get jws(): string | undefined {
    return this.#jws;
  }

  set jws(value: string | undefined) {
    this.#jws = value;
  }

  /** Validated JSON data extensions attached to this mandate (`undefined` when empty). */
  get extensions(): JsonExtensions | undefined {
    return Object.keys(this.#extensions).length > 0 ? {...this.#extensions} : undefined;
  }

  /** Wire-format cryptographic links (`undefined` when empty). */
  get mandate_links(): readonly MandateLink[] | undefined {
    return this.#links.length > 0 ? this.#links.map((l) => ({...l})) : undefined;
  }

  /** Typed cryptographic links connecting this mandate to other mandates (always an array). */
  get links(): readonly MandateLink[] {
    return this.#links.map((l) => ({...l}));
  }

  /** Reads and parses a typed extension using its `MandateExtensionDefinition`. */
  getExtension<T extends JsonValue>(definition: MandateExtensionDefinition<T>): T | undefined {
    const raw = this._rawExtensions()[definition.namespace];
    if (raw === undefined) return undefined;
    return definition.parse(raw);
  }

  private _rawExtensions(): Record<string, JsonValue> {
    return this.#extensions;
  }

  /** Attaches a typed extension validated by its `MandateExtensionDefinition` (invalidates prior `jws`). */
  withExtension<T extends JsonValue>(definition: MandateExtensionDefinition<T>, value: T): this {
    const serialized = definition.serialize ? definition.serialize(value) : value;
    const parsed = definition.parse(serialized);
    const validated = normalizeJsonExtensions(
      {[definition.namespace]: parsed},
      `mandate "${this.id}" extension "${definition.namespace}"`,
    );
    if (validated) {
      this.#extensions[definition.namespace] = validated[definition.namespace]!;
      this.#jws = undefined;
    }
    return this;
  }

  /** Attaches a free-form JSON data extension under `namespace` (invalidates prior `jws`). */
  setExtension(namespace: string, value: JsonValue): this {
    const validated = normalizeJsonExtensions(
      {[namespace]: value},
      `mandate "${this.id}" extension "${namespace}"`,
    );
    if (validated) {
      this.#extensions[namespace.trim()] = validated[namespace.trim()]!;
      this.#jws = undefined;
    }
    return this;
  }

  /** Validates all registered (or explicitly passed) extension definitions present on this mandate. */
  validateExtensions(
    definitions?: readonly MandateExtensionDefinition[],
  ): Readonly<Record<string, JsonValue>> {
    const ctor = this.constructor as typeof AP2Mandate;
    const defs = definitions ?? ctor.extensionDefinitions ?? [];
    const parsed: Record<string, JsonValue> = {};
    for (const def of defs) {
      const raw = this.#extensions[def.namespace];
      if (raw !== undefined) {
        parsed[def.namespace] = def.parse(raw);
      }
    }
    return parsed;
  }

  /** Adds a typed cryptographic link from this mandate to `target`. */
  linkTo(
    target: AP2Mandate | {id: string; hash?: string},
    rel: MandateLinkRel,
  ): this {
    const link: MandateLink =
      target instanceof AP2Mandate
        ? {
            rel,
            targetId: target.id,
            targetHash: target.mandateHash(),
          }
        : {
            rel,
            targetId: target.id,
            ...(target.hash ? {targetHash: target.hash} : {}),
          };
    this.#links = dedupeLinks([...this.#links, link]);
    return this;
  }

  /** Builds the canonical JWT claim set from all own wire payload fields + `vct` + `extensions` + `mandate_links`. */
  toJwtClaims(): Record<string, unknown> {
    const claims: Record<string, unknown> = {};
    if (this.vct) claims.vct = this.vct;
    for (const [k, v] of Object.entries(this)) {
      if (v !== undefined) claims[k] = v;
    }
    if (Object.keys(this.#extensions).length > 0) {
      claims.extensions = {...this.#extensions};
    }
    if (this.#links.length > 0) {
      claims.mandate_links = this.#links.map((l) => ({...l}));
    }
    return claims;
  }

  /** JSON serialization outputs the exact canonical AP2 wire claim object. */
  toJSON(): Record<string, unknown> {
    return this.toJwtClaims();
  }

  /** Deterministic `sha256:<hex>` commitment digest over this mandate's kind, vct, and wire claims. */
  mandateHash(): string {
    const canonical = stableJson({
      claims: this.toJwtClaims(),
      kind: this.kind,
      vct: this.vct,
    });
    return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
  }

  /**
   * Serializes this mandate into a lean `PersistedMandateRecord`.
   * When `this.jws` is set, omits redundant `claims` (already encoded inside `jws`).
   */
  toRecord(createdAt = Math.floor(Date.now() / 1000)): PersistedMandateRecord {
    const checkoutId = this.checkoutId;
    if (this.#jws) {
      return {
        id: this.id,
        kind: this.kind,
        ...(checkoutId ? {checkoutId} : {}),
        jws: this.#jws,
        links: this.links,
        createdAt,
      };
    }
    return {
      id: this.id,
      kind: this.kind,
      ...(checkoutId ? {checkoutId} : {}),
      claims: this.toJwtClaims(),
      links: this.links,
      createdAt,
    };
  }

  /**
   * Verifies the signature of a compact JWS, and its `typ` when given, and answers its claims, extensions and
   * links. Throws when the signature, the `typ` or the expiry does not verify.
   */
  static async verify<TClaims extends Record<string, unknown> = Record<string, unknown>>(
    jws: string,
    keyOrGetKey: LaneCryptoKey | JWTVerifyGetKey,
    expectedTypOrOptions?: string | {expectedTyp?: string; now?: () => number},
  ): Promise<VerifiedMandateRecord<TClaims>> {
    const expectedTyp =
      typeof expectedTypOrOptions === 'string' ? expectedTypOrOptions : expectedTypOrOptions?.expectedTyp;
    const currentDate =
      typeof expectedTypOrOptions === 'object' && expectedTypOrOptions?.now
        ? new Date(expectedTypOrOptions.now() * 1000)
        : undefined;
    const verifyOpts = {
      algorithms: [...ALLOWED_SIG_ALGS],
      ...(expectedTyp ? {typ: expectedTyp} : {}),
      ...(currentDate ? {currentDate} : {}),
    };
    const res =
      typeof keyOrGetKey === 'function'
        ? await jwtVerify(jws, keyOrGetKey, verifyOpts)
        : await jwtVerify(jws, keyOrGetKey, verifyOpts);
    const payload = res.payload as Record<string, unknown>;
    const rawExt =
      payload.extensions && typeof payload.extensions === 'object' && !Array.isArray(payload.extensions)
        ? normalizeJsonExtensions(payload.extensions as Record<string, unknown>, 'verified mandate extensions')
        : undefined;
    const rawLinks = Array.isArray(payload.mandate_links) ? (payload.mandate_links as MandateLink[]) : [];
    return {
      jws,
      ...(typeof res.protectedHeader.typ === 'string' ? {jwtType: res.protectedHeader.typ} : {}),
      ...(typeof res.protectedHeader.kid === 'string' ? {kid: res.protectedHeader.kid} : {}),
      ...(typeof res.protectedHeader.alg === 'string' ? {alg: res.protectedHeader.alg} : {}),
      claims: payload as Readonly<TClaims>,
      ...(rawExt ? {extensions: rawExt} : {}),
      links: dedupeLinks(rawLinks),
    };
  }
}

/** What a signer signs: a JWS `typ` and the claims. Every `AP2Mandate` and a `ChargeReceipt` offer both. */
export type Signable = {readonly jwtType: string; toJwtClaims(): object};

/**
 * Signs `signable` with the first of `signingKeys` and answers the compact JWS. The protected header is
 * `{alg, kid, typ}` in that order, with `typ` the `jwtType` of `signable`, and the payload is the JSON of
 * `toJwtClaims()`. The local key signer calls it.
 */
export async function signJws(signingKeys: LaneKeyPair | readonly LaneKeyPair[], signable: Signable): Promise<string> {
  const active = normalizeKeyPairs(signingKeys, 'signing')[0]!;
  return new SignJWT({...signable.toJwtClaims()})
    .setProtectedHeader({alg: active.alg ?? DEFAULT_SIG_ALG, kid: active.kid, typ: signable.jwtType})
    .sign(active.privateKey);
}
