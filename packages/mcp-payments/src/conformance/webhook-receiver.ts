/**
 * @file `conformanceWebhookReceiver`, the in-process webhook endpoint that stands for the wallet of the processor suite,
 * and the Standard Webhooks signature that the processor of the wallet suite puts on the event it sends.
 */

import {createHmac, randomBytes} from 'node:crypto';

/** One webhook delivery: its headers, with lower-case names, and its raw body. */
export type ReceivedWebhook = {readonly headers: Readonly<Record<string, string>>; readonly rawBody: string};

/**
 * An in-process webhook endpoint: configure the processor under test to post the reauthorization webhook of its wallet
 * to `url` with `secret`, hand each delivery to `deliver`, and pass the receiver as `walletWebhook`. `deliveries`
 * answers what it took.
 */
export type ConformanceWebhookReceiver = {
  readonly url: string;
  readonly secret: string;
  deliver(delivery: ReceivedWebhook): void;
  deliveries(): readonly ReceivedWebhook[];
};

/** Answers a new Standard Webhooks secret: `whsec_` and the base64 of 32 random bytes. */
export const newWebhookSecret = (): string => `whsec_${randomBytes(32).toString('base64')}`;

/** Builds a receiver at `url` (default `https://wallet-webhook.conformance.test/reauthorization`) with `secret` (default a new one). */
export function conformanceWebhookReceiver(options: {url?: string; secret?: string} = {}): ConformanceWebhookReceiver {
  const received: ReceivedWebhook[] = [];
  return {
    url: options.url ?? 'https://wallet-webhook.conformance.test/reauthorization',
    secret: options.secret ?? newWebhookSecret(),
    deliver: (delivery) => {
      received.push({headers: Object.fromEntries(Object.entries(delivery.headers).map(([k, v]) => [k.toLowerCase(), v])), rawBody: delivery.rawBody});
    },
    deliveries: () => [...received],
  };
}

/** Answers the `webhook-id`, `webhook-timestamp` and `webhook-signature` headers of `rawBody` under `secret`. */
export function signedWebhookHeaders(input: {id: string; rawBody: string; secret: string; nowSec?: number}): Record<string, string> {
  const timestamp = String(input.nowSec ?? Math.floor(Date.now() / 1000));
  const key = Buffer.from(input.secret.replace(/^whsec_/, ''), 'base64');
  const signature = createHmac('sha256', key).update(`${input.id}.${timestamp}.${input.rawBody}`, 'utf8').digest('base64');
  return {'webhook-id': input.id, 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}`};
}
