/**
 * @file Stateless continuation of a fixed-price checkout with no merchant login.
 * The ref is a bearer credential. Keep it in MCP metadata, out of tool arguments and approval links.
 */
import {createHmac, hkdfSync, randomUUID, timingSafeEqual} from 'node:crypto';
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
  | {checkoutId?: never; sign(quote: Pick<FrozenQuote, 'checkoutId' | 'expiresAt'>): string}
);

/** Only a merchant resolver can opt in. No caller-supplied subject or session id establishes a guest. */
export class GuestCaller {
  readonly #key: Buffer;

  constructor(secret: string, clientId: string, resource: string) {
    this.#key = Buffer.from(hkdfSync('sha256', secret, 'lane/guest/v1', JSON.stringify([clientId, resource]), 32));
  }

  /** @internal */
  scope(ref: unknown, quoteId: string, contractHash: string): GuestScope | null {
    const sign = (payload: string) => createHmac('sha256', this.#key)
      .update(JSON.stringify([quoteId, contractHash, payload])).digest('base64url');
    if (ref === undefined) {
      const sub = 'guest:' + randomUUID();
      return {
        caller: {sub},
        sign: ({checkoutId, expiresAt}) => {
          const payload = Buffer.from(JSON.stringify([sub, checkoutId, expiresAt])).toString('base64url');
          return payload + '.' + sign(payload);
        },
      };
    }
    if (typeof ref !== 'string' || ref.length > 2048) return null;
    const [payload, mac, rest] = ref.split('.');
    if (!payload || !mac || rest !== undefined) return null;
    const expected = Buffer.from(sign(payload));
    const supplied = Buffer.from(mac);
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return null;
    // Only this SDK mints authenticated payloads. A retry can open its exact checkout, never freeze a replacement.
    const [sub, checkoutId, expiresAt] = JSON.parse(Buffer.from(payload, 'base64url').toString()) as [string, string, string];
    if (!(Date.parse(expiresAt) > Date.now())) return null;
    return {caller: {sub}, checkoutId, ref};
  }
}
