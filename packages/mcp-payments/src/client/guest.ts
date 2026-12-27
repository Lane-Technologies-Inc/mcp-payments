/**
 * @file Stateless continuation of a fixed-price checkout with no merchant login.
 * The ref is a bearer credential. Keep it in MCP metadata, out of tool arguments and approval links.
 */
import {
  base64UrlDecodeString,
  base64UrlEncode,
  hkdfSha256HmacKey,
  hmacSha256Base64Url,
  randomUuidWeb,
  timingSafeEqualBytes,
  utf8Encode,
} from '../lib/web-crypto.js';
import type {CallerIdentity} from '../checkout/identities.js';
import type {FrozenQuote} from '../checkout/handoff.js';

/** The MCP metadata key for one guest checkout's signed continuation. */
export const GUEST_REF = 'lane/guestRef';
/** The opt-in MCP metadata key for a sandbox-only CLI request and its result. */
export const SANDBOX_TRY = 'lane/try';

/** MCP SDK v1 puts request metadata on extra, v2 on extra.mcpReq. */
export function requestMeta(extra: unknown): Record<string, unknown> {
  const ctx = extra as {_meta?: Record<string, unknown>; mcpReq?: {_meta?: Record<string, unknown>}} | undefined;
  return ctx?.mcpReq?._meta ?? ctx?._meta ?? {};
}

/** A new caller that can sign its checkout or a returning caller bound to an existing checkout. */
export type GuestScope = {
  caller: CallerIdentity;
} & (
  | {checkoutId: string; ref: string}
  | {checkoutId?: never; sign(quote: Pick<FrozenQuote, 'checkoutId' | 'expiresAt'>): Promise<string>}
);

/** Only a merchant resolver can opt in. No caller-supplied subject or session id establishes a guest. */
export class GuestCaller {
  readonly #secret: string;
  readonly #clientId: string;
  readonly #resource: string;
  #key?: Promise<CryptoKey>;

  constructor(secret: string, clientId: string, resource: string) {
    this.#secret = secret;
    this.#clientId = clientId;
    this.#resource = resource;
  }

  #deriveKey(): Promise<CryptoKey> {
    if (!this.#key) {
      const pending = hkdfSha256HmacKey(
        this.#secret,
        'lane/guest/v1',
        JSON.stringify([this.#clientId, this.#resource]),
        32,
      ).catch((err: unknown) => {
        if (this.#key === pending) this.#key = undefined;
        throw err;
      });
      this.#key = pending;
    }
    return this.#key;
  }

  /** @internal */
  async scope(ref: unknown, quoteId: string, contractHash: string): Promise<GuestScope | null> {
    const key = await this.#deriveKey();
    const sign = (payload: string) => hmacSha256Base64Url(key, JSON.stringify([quoteId, contractHash, payload]));
    if (ref === undefined) {
      const sub = 'guest:' + randomUuidWeb();
      return {
        caller: {sub},
        sign: async ({checkoutId, expiresAt}) => {
          const payload = base64UrlEncode(JSON.stringify([sub, checkoutId, expiresAt]));
          return payload + '.' + (await sign(payload));
        },
      };
    }
    if (typeof ref !== 'string' || ref.length > 2048) return null;
    const [payload, mac, rest] = ref.split('.');
    if (!payload || !mac || rest !== undefined) return null;
    const expected = utf8Encode(await sign(payload));
    const supplied = utf8Encode(mac);
    if (!timingSafeEqualBytes(expected, supplied)) return null;
    const [sub, checkoutId, expiresAt] = JSON.parse(base64UrlDecodeString(payload)) as [string, string, string];
    if (!(Date.parse(expiresAt) > Date.now())) return null;
    return {caller: {sub}, checkoutId, ref};
  }
}
