/**
 * @file Topology 2: Multi-process / multi-port isolation on one machine behind a standard reverse proxy (`Caddyfile` or
 * `nginx.conf`). Each service boundary gets its own Connect router and local port:
 * - `:3009` — settlement server (`CheckoutService`, `BillingService`, `DisputeService`)
 * - `:3011` — wallet server (the wallet `CheckoutService` at each `checkout_url`, `/checkouts/<token>/<rpc>`)
 */

import {pathToFileURL} from 'node:url';
import {BillingService, CheckoutService, DisputeService} from '@getonlane/mcp-payments-proto/processor/v1';
import {
  createNodeHttpServer,
  createProcessorServices,
  mountConnectFetch,
  mountWalletCheckoutFetch,
  type FetchHandler,
  type ProcessorTemplateOptions,
} from './services.js';

/** Path-prefix dispatch rules mirroring `Caddyfile` and `nginx.conf`. */
export const REVERSE_PROXY_ROUTES = [
  {prefix: '/checkouts/', target: 'wallet' as const, port: 3011},
  {prefix: `/${CheckoutService.typeName}/`, target: 'settlement' as const, port: 3009},
  {prefix: `/${BillingService.typeName}/`, target: 'settlement' as const, port: 3009},
  {prefix: `/${DisputeService.typeName}/`, target: 'settlement' as const, port: 3009},
] as const;

/**
 * Builds two independent Fetch handlers — one per service boundary — plus an in-memory path-prefix dispatcher matching
 * the `Caddyfile` and `nginx.conf` rules so unit tests can exercise the split topology without sockets.
 */
export async function createSplitServiceRouters(options: ProcessorTemplateOptions) {
  const {providerJson, guard, services, checkoutUrlOf, openCheckoutToken} = await createProcessorServices(options);
  const settlement = mountConnectFetch(
    (router) => {
      router.service(CheckoutService, services.processorSession);
      router.service(BillingService, services.processorBilling);
      router.service(DisputeService, services.processorDispute);
    },
    [guard],
  );
  const wallet = mountWalletCheckoutFetch(services.walletCheckout, openCheckoutToken);
  const targets: Record<'settlement' | 'wallet', FetchHandler> = {settlement, wallet};
  const routedCalls: {target: 'settlement' | 'wallet'; pathname: string}[] = [];
  const gatewayFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const pathname = new URL(req.url).pathname;
    const match = REVERSE_PROXY_ROUTES.find((rule) => pathname.startsWith(rule.prefix));
    if (!match) return new Response('not found', {status: 404});
    routedCalls.push({target: match.target, pathname});
    return targets[match.target](req);
  }) as typeof fetch;

  return {providerJson, settlement, wallet, fetch: gatewayFetch, routedCalls, checkoutUrlOf};
}

const isEntrypoint = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  const apiKey = process.env.PROCESSOR_API_KEY ?? 'dev-processor-key';
  const {settlement, wallet} = await createSplitServiceRouters({auth: {type: 'bearer_api_key', apiKey}, baseUrl: 'http://127.0.0.1:8080'});
  createNodeHttpServer(settlement).listen(3009, '127.0.0.1', () => {
    process.stdout.write('Settlement services listening on http://127.0.0.1:3009\n');
  });
  createNodeHttpServer(wallet).listen(3011, '127.0.0.1', () => {
    process.stdout.write('Wallet CheckoutService listening on http://127.0.0.1:3011\n');
  });
  process.stdout.write(
    'Start Caddy (`caddy run --config ./Caddyfile`) or nginx (`nginx -c "$PWD/nginx.conf"`) to expose :8080.\n',
  );
}
