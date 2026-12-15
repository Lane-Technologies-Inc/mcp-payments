/**
 * @file `WebhookHandler` and `createWebhookHandler`: event-driven Standard Webhooks dispatcher supporting
 * declarative config callbacks, chainable `.on(event, callback)` / `.off(event, callback)` subscriptions, wildcard
 * `'*'` listeners, per-call `handle(input, callbacks)` overrides, and OTLP telemetry log callbacks.
 */

import {WEBHOOK_EVENT_TYPES} from '../definitions.js';
import type {TelemetryOtlpLogsEvent, WebhookEvent} from './events.js';
import {
  verifyOtlpLogsWebhook,
  verifyWebhook,
  type OtlpLogsCallback,
  type VerifiedWebhook,
  type WebhookAnswer,
  type WebhookCallback,
  type WebhookDelivery,
  type WebhookEventKey,
  type WebhookHandlers,
  type WebhookRequest,
  type WebhooksConfig,
} from './verify-webhook.js';

/** Internal executor invoked when a Lane-connected callback returns a dispute or settlement action answer. */
export type WebhookActionExecutor = (event: WebhookEvent, answer: unknown) => Promise<WebhookAnswer>;

/** Erased internal callback stored in the listener map. */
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

const failed = (err: unknown): WebhookAnswer => ({
  status: 500,
  error: err instanceof Error ? err.message : 'the webhook handler threw',
});

/**
 * Event-driven Standard Webhooks handler backed by private signing secrets and typed per-event callback registries.
 * Register callbacks at construction (`webhooks.on`), imperatively via `.on(event, callback)` / `.on(map)` /
 * `.on('*', callback)` / `.onOtlpLogs(callback)`, or per delivery via `handle(input, callbacks)`.
 */
export class WebhookHandler<TActions extends boolean = false> {
  readonly #secret?: string | readonly string[];
  readonly #otlpSecret?: string | readonly string[];
  readonly #listeners = new Map<WebhookEventKey, Set<AnyCallback>>();
  readonly #otlpListeners = new Set<OtlpLogsCallback>();
  readonly #executeAction?: WebhookActionExecutor;

  constructor(config?: WebhooksConfig<TActions>, executeAction?: WebhookActionExecutor) {
    this.#secret = config?.secret;
    this.#otlpSecret = config?.otlpLogs?.secret;
    this.#executeAction = executeAction;
    if (config?.on) this.on(config.on);
    if (config?.otlpLogs?.handler) this.onOtlpLogs(config.otlpLogs.handler);
  }

  /** Subscribes a typed callback to one specific webhook event (or `'*'` for every verified event). Chainable. */
  on<E extends WebhookEventKey>(event: E, callback: WebhookCallback<E, TActions>): this;
  /** Subscribes a map of typed callbacks keyed by webhook event name (and/or `'*'`). Chainable. */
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

  /** Removes a previously registered callback for `event` (or `'*'`). Chainable. */
  off<E extends WebhookEventKey>(event: E, callback: WebhookCallback<E, TActions>): this {
    assertEventKey(event);
    const set = this.#listeners.get(event);
    if (set) {
      set.delete(callback as AnyCallback);
      if (set.size === 0) this.#listeners.delete(event);
    }
    return this;
  }

  /** Subscribes a callback to verified `telemetry.otlp_logs` export deliveries. Chainable. */
  onOtlpLogs(callback: OtlpLogsCallback): this {
    assertCallback('telemetry.otlp_logs', callback);
    this.#otlpListeners.add(callback);
    return this;
  }

  /** Removes a previously registered `telemetry.otlp_logs` callback. Chainable. */
  offOtlpLogs(callback: OtlpLogsCallback): this {
    this.#otlpListeners.delete(callback);
    return this;
  }

  /**
   * Verifies one Standard Webhooks delivery against `webhooks.secret`, invokes every callback registered for its event
   * (plus any per-call `callbacks` and `'*'` wildcard callbacks) with `(event, delivery)`, executes any dispute or
   * settlement action returned on a Lane-connected handler, and answers the HTTP status for the merchant to return.
   * Throws `TypeError` when no valid `webhooks.secret` is configured or `callbacks` contains an unknown event key.
   */
  async handle(input: WebhookRequest, callbacks?: WebhookHandlers<TActions>): Promise<WebhookAnswer> {
    const perCall = callbacks !== undefined ? new Map(parseHandlerMap(callbacks)) : undefined;
    if (!this.#secret) {
      throw new TypeError('lane.webhooks.handle needs `webhooks.secret` in the config of createLanePayments');
    }
    let verified: VerifiedWebhook | null;
    try {
      verified = verifyWebhook({rawBody: input.rawBody, headers: input.headers, secret: this.#secret});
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

  /**
   * Verifies one Standard Webhooks delivery to the telemetry export endpoint against `webhooks.otlpLogs.secret`,
   * invokes every registered OTLP logs callback (plus an optional per-call `callback`), and answers the HTTP status.
   * Throws `TypeError` when no valid `webhooks.otlpLogs.secret` is configured.
   */
  async handleOtlpLogs(input: WebhookRequest, callback?: OtlpLogsCallback): Promise<WebhookAnswer> {
    if (callback !== undefined) assertCallback('telemetry.otlp_logs', callback);
    if (!this.#otlpSecret) {
      throw new TypeError('lane.webhooks.handleOtlpLogs needs `webhooks.otlpLogs` in the config of createLanePayments');
    }
    let logs: TelemetryOtlpLogsEvent;
    try {
      logs = verifyOtlpLogsWebhook({rawBody: input.rawBody, headers: input.headers, secret: this.#otlpSecret});
    } catch (err) {
      if (err instanceof TypeError) throw err;
      return {status: 400, error: (err as Error).message};
    }
    const listeners = [...this.#otlpListeners, ...(callback ? [callback] : [])];
    try {
      for (const listener of listeners) {
        await listener(logs);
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

/**
 * Builds a standalone event-driven `WebhookHandler` for verifying and routing Lane Standard Webhooks deliveries
 * without instantiating a full `LanePayments` client. Attach callbacks with `.on(event, callback)` or in `config.on`.
 */
export function createWebhookHandler(config?: WebhooksConfig<false>): WebhookHandler<false> {
  return new WebhookHandler<false>(config);
}
