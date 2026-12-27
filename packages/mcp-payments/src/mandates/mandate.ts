/**
 * @file The base class of every AP2 mandate, with the extensions, links and records that mandates share, and the
 * signing of a mandate.
 */

import {jwtVerify, SignJWT, type JWTVerifyGetKey} from 'jose';
import {ALLOWED_SIG_ALGS, DEFAULT_SIG_ALG, MAX_RECEIPT_METADATA_KEYS} from '../definitions.js';
import {normalizeKeyPairs, type LaneCryptoKey, type LaneKeyPair} from '../lib/crypto.js';
import {normalizeJsonExtensions, stableJson, type JsonExtensions, type JsonValue} from '../lib/json.js';
import {randomUuidWeb, sha256Hex} from '../lib/web-crypto.js';

/**
 * A typed extension of an `AP2Mandate`, a line item or a cart, which a merchant, a processor or a wallet declares.
 */
export type MandateExtensionDefinition<T extends JsonValue = JsonValue> = {
  /** The unique key of the extension, such as `"com.acme.travel/v1"`. */
  readonly namespace: string;
  readonly description?: string;
  /** Checks the raw JSON and answers the typed value. */
  parse(raw: JsonValue): T;
  /** Converts the typed value to JSON. Without it, the typed value is the JSON. */
  serialize?(value: T): JsonValue;
};

/** One metadata value. A number must be finite. */
export type ReceiptMetadataValue = string | number | boolean;

/** Flat merchant metadata with at most 50 keys. `normalizeReceiptMetadata` checks it. */
export type ReceiptMetadata = Readonly<Record<string, ReceiptMetadataValue>>;

/**
 * Checks and copies receipt metadata. Throws `TypeError` for a nested value, a number that is not finite, a blank key
 * or more than 50 keys. Answers `undefined` for no metadata.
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

/** How one mandate relates to another in the mandate graph. */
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
 * One link from a mandate to another mandate or to a checkout. `targetHash` is there when the link commits to the
 * target.
 */
export type MandateLink = {
  rel: MandateLinkRel;
  targetId: string;
  targetHash?: string;
};

/**
 * One mandate as Lane stores it on the `mandate:<id>` stream. With a `jws`, the claims are only in the `jws`. Read them
 * with `fromJws` of the mandate class or with `AP2Mandate.verify(record.jws, key)`.
 */
export type PersistedMandateRecord<TClaims extends Record<string, unknown> = Record<string, unknown>> = {
  id: string;
  kind: string;
  checkoutId?: string;
  jws?: string;
  claims?: Readonly<TClaims>;
  links: readonly MandateLink[];
  /** The time of the record in Unix seconds. On the wire it is an `Instant`. */
  createdAt: number;
};

/** The answer of `AP2Mandate.verify`. `jwtType`, `kid` and `alg` come from the JWS header. */
export type VerifiedMandateRecord<TClaims extends Record<string, unknown> = Record<string, unknown>> = {
  jws: string;
  jwtType?: string;
  kid?: string;
  alg?: string;
  claims: Readonly<TClaims>;
  extensions?: JsonExtensions;
  links: readonly MandateLink[];
};

/** The fields that every mandate constructor takes. */
export type AP2MandateBaseInit = {
  /** An id that replaces the one that the mandate derives. */
  id?: string;
  /** A checkout id that replaces the one that the mandate derives. */
  checkoutId?: string;
  /** The compact JWS of a mandate that is already signed. */
  jws?: string;
  iss?: string;
  sub?: string;
  aud?: string | readonly string[];
  jti?: string;
  /** Unix seconds. */
  iat?: number;
  /** Unix seconds. */
  exp?: number;
  /** JSON data by namespace, which `mandateHash` commits to. */
  extensions?: JsonExtensions;
  /** Links to related mandates. */
  mandate_links?: readonly MandateLink[];
  /** More links, which the mandate adds to `mandate_links`. */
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
 * The base of every signed AP2 mandate. A merchant can subclass it for a mandate of its own and sign it with
 * `lane.signMandate`.
 *
 * A subclass must:
 * - put each wire field on the instance as an own property, because `toJwtClaims` signs the own fields.
 * - answer a constant `kind`, `jwtType` and `vct`.
 *
 * `withExtension` and `setExtension` remove the stored `jws`. `linkTo` does not, so call it before `lane.signMandate`.
 */
export abstract class AP2Mandate<TKind extends string = string> {
  /** The extension definitions that `validateExtensions` uses by default. A subclass may override them. */
  static readonly extensionDefinitions: readonly MandateExtensionDefinition<JsonValue>[] = [];

  /** The kind of the mandate. It is not a JWT claim. */
  abstract get kind(): TKind;
  /** The `typ` of the JWS header. It is not a JWT claim. */
  abstract get jwtType(): string;
  /** The `vct` claim, the type of the mandate. */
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

  /** Throws for an invalid extension. */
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

  /** The id that the record and the links of the mandate use. Without one, the mandate makes a random id. */
  get id(): string {
    if (this.#explicitId) return this.#explicitId;
    if (this.jti) return this.jti;
    this.#fallbackId ??= `mnd_${randomUuidWeb().replace(/-/g, '')}`;
    return this.#fallbackId;
  }

  /** The id of the checkout that the mandate belongs to. */
  get checkoutId(): string | undefined {
    return this.#explicitCheckoutId;
  }

  /** The compact JWS, once the mandate is signed or decoded from one. */
  get jws(): string | undefined {
    return this.#jws;
  }

  set jws(value: string | undefined) {
    this.#jws = value;
  }

  /** A copy of the extensions, or `undefined` when there are none. */
  get extensions(): JsonExtensions | undefined {
    return Object.keys(this.#extensions).length > 0 ? {...this.#extensions} : undefined;
  }

  /** The links in wire form, or `undefined` when there are none. */
  get mandate_links(): readonly MandateLink[] | undefined {
    return this.#links.length > 0 ? this.#links.map((l) => ({...l})) : undefined;
  }

  /** The links to other mandates and checkouts, or an empty array. */
  get links(): readonly MandateLink[] {
    return this.#links.map((l) => ({...l}));
  }

  /** Answers the parsed extension of `definition`, or `undefined` when the mandate has none. */
  getExtension<T extends JsonValue>(definition: MandateExtensionDefinition<T>): T | undefined {
    const raw = this._rawExtensions()[definition.namespace];
    if (raw === undefined) return undefined;
    return definition.parse(raw);
  }

  private _rawExtensions(): Record<string, JsonValue> {
    return this.#extensions;
  }

  /** Sets the extension of `definition` after its `parse` accepts it, and removes the stored `jws`. */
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

  /** Sets JSON data under `namespace`, and removes the stored `jws`. */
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

  /** Answers each extension that `definitions` or `extensionDefinitions` name, parsed. Throws when a `parse` throws. */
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

  /** Adds a link to `target`. A mandate target adds its `mandateHash` to the link. */
  async linkTo(
    target: AP2Mandate | {id: string; hash?: string},
    rel: MandateLinkRel,
  ): Promise<this> {
    const link: MandateLink =
      target instanceof AP2Mandate
        ? {
            rel,
            targetId: target.id,
            targetHash: await target.mandateHash(),
          }
        : {
            rel,
            targetId: target.id,
            ...(target.hash ? {targetHash: target.hash} : {}),
          };
    this.#links = dedupeLinks([...this.#links, link]);
    return this;
  }

  /** Answers the claims to sign, which are `vct`, the own fields of the instance, `extensions` and `mandate_links`. */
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

  /** Answers `toJwtClaims()`, so `JSON.stringify` writes the claims. */
  toJSON(): Record<string, unknown> {
    return this.toJwtClaims();
  }

  /** Answers the `sha256:<hex>` hash of the kind, the `vct` and the claims. */
  async mandateHash(): Promise<string> {
    const canonical = stableJson({
      claims: this.toJwtClaims(),
      kind: this.kind,
      vct: this.vct,
    });
    return `sha256:${await sha256Hex(canonical)}`;
  }

  /** Answers the record that Lane stores. It leaves out the claims when there is a `jws`, which holds them. */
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
   * Verifies the signature of a compact JWS, its `typ` when given, its `iss` (matching `expectedIssuer` when given),
   * and its `exp` (required unless `requireExp` is `false`), and answers its claims, extensions and links. Throws when
   * the signature, `typ`, `iss` or expiry does not verify.
   */
  static async verify<TClaims extends Record<string, unknown> = Record<string, unknown>>(
    jws: string,
    keyOrGetKey: LaneCryptoKey | JWTVerifyGetKey,
    expectedTypOrOptions?: string | {expectedTyp?: string; expectedIssuer?: string; requireExp?: boolean; now?: () => number},
  ): Promise<VerifiedMandateRecord<TClaims>> {
    const opts = typeof expectedTypOrOptions === 'object' && expectedTypOrOptions !== null ? expectedTypOrOptions : undefined;
    const expectedTyp = typeof expectedTypOrOptions === 'string' ? expectedTypOrOptions : opts?.expectedTyp;
    const expectedIssuer = opts?.expectedIssuer;
    const requireExp = opts?.requireExp !== false;
    const currentDate = opts?.now ? new Date(opts.now() * 1000) : undefined;
    const verifyOpts = {
      algorithms: [...ALLOWED_SIG_ALGS],
      requiredClaims: requireExp ? ['iss', 'exp'] : ['iss'],
      ...(expectedTyp ? {typ: expectedTyp} : {}),
      ...(expectedIssuer ? {issuer: expectedIssuer} : {}),
      ...(currentDate ? {currentDate} : {}),
    };
    const res =
      typeof keyOrGetKey === 'function'
        ? await jwtVerify(jws, keyOrGetKey, verifyOpts)
        : await jwtVerify(jws, keyOrGetKey, verifyOpts);
    const payload = res.payload as Record<string, unknown>;
    if (typeof payload.iss !== 'string' || payload.iss.trim() === '') {
      throw new RangeError('verified mandate iss must be a non-empty string');
    }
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

/** What a signer signs, a JWS `typ` and the claims. Every `AP2Mandate` and `ChargeReceipt` is one. */
export type Signable = {readonly jwtType: string; toJwtClaims(): object};

/**
 * Signs `signable` with the first of `signingKeys` and answers the compact JWS. The protected header is
 * `{alg, kid, typ}`, in that order.
 */
export async function signJws(signingKeys: LaneKeyPair | readonly LaneKeyPair[], signable: Signable): Promise<string> {
  const active = normalizeKeyPairs(signingKeys, 'signing')[0]!;
  return new SignJWT({...signable.toJwtClaims()})
    .setProtectedHeader({alg: active.alg ?? DEFAULT_SIG_ALG, kid: active.kid, typ: signable.jwtType})
    .sign(active.privateKey);
}
