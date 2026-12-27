/**
 * @file The webhook handler, which verifies each delivery and calls the callbacks of its event.
 */

import {WEBHOOK_EVENT_TYPES} from '../definitions.js';
import type {WebhookEvent} from './events.js';
import {
  verifyWebhook,
  type VerifiedWebhook,
  type WebhookAnswer,
  type WebhookCallback,
  type WebhookDelivery,
  type WebhookEventKey,
  type WebhookHandlers,
  type WebhookRequest,
  type WebhooksConfig,
} from './verify-webhook.js';

/** Sends the dispute or settlement answer of a callback to Lane. */
type WebhookActionExecutor = (event: WebhookEvent, answer: unknown) => Promise<WebhookAnswer>;

/** A callback of any event. */
type AnyCallback = (event: WebhookEvent, delivery: WebhookDelivery) => unknown | Promise<unknown>;

const VALID_EVENT_KEYS: ReadonlySet<string> = new Set([...WEBHOOK_EVENT_TYPES, '*']);

function assertEventKey(key: string): asserts key is WebhookEventKey {
  if (!VALID_EVENT_KEYS.has(key)) {
    throw new TypeError(`unknown webhook event "${key}"`);
  }
}

function assertCallback(key: string, fn: unknown): asserts fn is AnyCallback {
  if (typeof fn !== 'function') {
    throw new TypeError(`webhook handler for "${key}" must be a function`);
  }
}

function parseHandlerMap(handlers: unknown): Array<readonly [WebhookEventKey, AnyCallback]> {
  if (!handlers || typeof handlers !== 'object' || Array.isArray(handlers)) {
    throw new TypeError('webhook handlers must be an object mapping event names to callback functions');
  }
  const entries: Array<readonly [WebhookEventKey, AnyCallback]> = [];
  for (const [key, fn] of Object.entries(handlers as Record<string, unknown>)) {
    if (fn === undefined) continue;
    assertEventKey(key);
    assertCallback(key, fn);
    entries.push([key, fn]);
  }
  return entries;
}

const INTERNAL_WEBHOOK_ERROR = 'Internal webhook handler error';

const failed = (_err?: unknown): WebhookAnswer => ({
  status: 500,
  error: INTERNAL_WEBHOOK_ERROR,
});

/**
 * Verifies Standard Webhooks deliveries and calls the callbacks of each event. Give callbacks in the config, with `on`,
 * or for one delivery with `handle`.
 */
export class WebhookHandler<TActions extends boolean = false> {
  readonly #secret?: string | readonly string[];
  readonly #listeners = new Map<WebhookEventKey, Set<AnyCallback>>();
  readonly #executeAction?: WebhookActionExecutor;

  constructor(config?: WebhooksConfig<TActions>, executeAction?: WebhookActionExecutor) {
    this.#secret = config?.secret;
    this.#executeAction = executeAction;
    if (config?.on) this.on(config.on);
  }

  /** Adds a callback for `event`, or for every verified event with `'*'`. */
  on<E extends WebhookEventKey>(event: E, callback: WebhookCallback<E, TActions>): this;
  /** Adds each callback of `handlers`, by event name or `'*'`. */
  on(handlers: WebhookHandlers<TActions>): this;
  on(eventOrHandlers: WebhookEventKey | WebhookHandlers<TActions>, callback?: unknown): this {
    if (typeof eventOrHandlers === 'string') {
      assertEventKey(eventOrHandlers);
      assertCallback(eventOrHandlers, callback);
      this.#addListener(eventOrHandlers, callback);
      return this;
    }
    for (const [key, fn] of parseHandlerMap(eventOrHandlers)) {
      this.#addListener(key, fn);
    }
    return this;
  }

  /** Removes a callback that `on` added for `event`. */
  off<E extends WebhookEventKey>(event: E, callback: WebhookCallback<E, TActions>): this {
    assertEventKey(event);
    const set = this.#listeners.get(event);
    if (set) {
      set.delete(callback as AnyCallback);
      if (set.size === 0) this.#listeners.delete(event);
    }
    return this;
  }

  /**
   * Verifies one delivery, calls every callback of its event and then every `'*'` callback, `callbacks` included, sends
   * a dispute or settlement answer to Lane, and answers the HTTP status for the merchant to return. Throws `TypeError`
   * when `webhooks.secret` is missing or malformed, and for an unknown event name in `callbacks`.
   */
  async handle(input: WebhookRequest, callbacks?: WebhookHandlers<TActions>): Promise<WebhookAnswer> {
    const perCall = callbacks !== undefined ? new Map(parseHandlerMap(callbacks)) : undefined;
    if (!this.#secret) {
      throw new TypeError('lane.webhooks.handle needs `webhooks.secret` in the config of createLanePayments');
    }
    let verified: VerifiedWebhook | null;
    try {
      verified = await verifyWebhook({rawBody: input.rawBody, headers: input.headers, secret: this.#secret});
    } catch (err) {
      if (err instanceof TypeError) throw err;
      return {status: 400, error: (err as Error).message};
    }
    if (verified === null) return {status: 200};
    const delivery: WebhookDelivery = {id: verified.id, timestamp: verified.timestamp};
    const specific = [...(this.#listeners.get(verified.event.event) ?? [])];
    const perCallSpecific = perCall?.get(verified.event.event);
    if (perCallSpecific) specific.push(perCallSpecific);
    const wildcard = [...(this.#listeners.get('*') ?? [])];
    const perCallWildcard = perCall?.get('*');
    if (perCallWildcard) wildcard.push(perCallWildcard);
    try {
      let actionAnswer: unknown = undefined;
      for (const listener of specific) {
        const result = await listener(verified.event, delivery);
        if (result !== undefined) {
          if (actionAnswer !== undefined) {
            throw new Error(`multiple webhook handlers returned an answer for ${verified.event.event}`);
          }
          actionAnswer = result;
        }
      }
      for (const listener of wildcard) {
        await listener(verified.event, delivery);
      }
      if (actionAnswer !== undefined) {
        if (!this.#executeAction) {
          throw new Error(`webhook handler for ${verified.event.event} returned an action answer without a Lane client`);
        }
        return await this.#executeAction(verified.event, actionAnswer);
      }
      return {status: 200};
    } catch (err) {
      return failed(err);
    }
  }

  #addListener(event: WebhookEventKey, callback: AnyCallback): void {
    let set = this.#listeners.get(event);
    if (!set) {
      set = new Set();
      this.#listeners.set(event, set);
    }
    set.add(callback);
  }
}

/** Answers a `WebhookHandler` that works without a `LanePayments` client. */
export function createWebhookHandler(config?: WebhooksConfig<false>): WebhookHandler<false> {
  return new WebhookHandler<false>(config);
}
