/**
 * @file Topology 2: Multi-process / multi-port isolation on one machine behind a standard reverse proxy (`Caddyfile` or
 * `nginx.conf`). Each service boundary gets its own Connect router and local port:
 * - `:3009` — settlement server (`ProcessorSessionService`, `ProcessorBillingService`, `ProcessorDisputeService`)
 * - `:3010` — PCI-isolated card vault server (`BuyerVaultService`)
 * - `:3011` — wallet approval server (`WalletService`)
 */

import {pathToFileURL} from 'node:url';
import {
  BuyerVaultService,
  ProcessorBillingService,
  ProcessorDisputeService,
  ProcessorSessionService,
  WalletService,
} from '@getonlane/mcp-payments-proto';
import {
  createNodeHttpServer,
  createProcessorServices,
  mountConnectFetch,
  type FetchHandler,
  type ProcessorTemplateOptions,
} from './services.js';

/** Service-prefix dispatch rules mirroring `Caddyfile` and `nginx.conf`. */
export const REVERSE_PROXY_ROUTES = [
  {prefix: `/${BuyerVaultService.typeName}/`, target: 'vault' as const, port: 3010},
  {prefix: `/${WalletService.typeName}/`, target: 'wallet' as const, port: 3011},
  {prefix: `/${ProcessorSessionService.typeName}/`, target: 'settlement' as const, port: 3009},
  {prefix: `/${ProcessorBillingService.typeName}/`, target: 'settlement' as const, port: 3009},
  {prefix: `/${ProcessorDisputeService.typeName}/`, target: 'settlement' as const, port: 3009},
] as const;

/**
 * Builds three independent Connect Fetch handlers — one per service boundary — plus an in-memory path-prefix dispatcher
 * matching the `Caddyfile` and `nginx.conf` rules so unit tests can exercise the split topology without sockets.
 */
export async function createSplitServiceRouters(options: ProcessorTemplateOptions) {
  const {providerJson, guard, services} = await createProcessorServices(options);
  const settlement = mountConnectFetch(
    (router) => {
      router.service(ProcessorSessionService, services.processorSession);
      router.service(ProcessorBillingService, services.processorBilling);
      router.service(ProcessorDisputeService, services.processorDispute);
    },
    [guard],
  );
  const vault = mountConnectFetch(
    (router) => {
      router.service(BuyerVaultService, services.buyerVault);
    },
    [guard],
  );
  const wallet = mountConnectFetch(
    (router) => {
      router.service(WalletService, services.wallet);
    },
    [guard],
  );
  const targets: Record<'settlement' | 'vault' | 'wallet', FetchHandler> = {settlement, vault, wallet};
  const routedCalls: {target: 'settlement' | 'vault' | 'wallet'; pathname: string}[] = [];
  const gatewayFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const pathname = new URL(req.url).pathname;
    const match = REVERSE_PROXY_ROUTES.find((rule) => pathname.startsWith(rule.prefix));
    if (!match) return new Response('not found', {status: 404});
    routedCalls.push({target: match.target, pathname});
    return targets[match.target](req);
  }) as typeof fetch;

  return {providerJson, settlement, vault, wallet, fetch: gatewayFetch, routedCalls};
}

const isEntrypoint = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  const apiKey = process.env.PROCESSOR_API_KEY ?? 'dev-processor-key';
  const {settlement, vault, wallet} = await createSplitServiceRouters({auth: {type: 'bearer_api_key', apiKey}, baseUrl: 'http://127.0.0.1:8080'});
  createNodeHttpServer(settlement).listen(3009, '127.0.0.1', () => {
    process.stdout.write('Settlement services listening on http://127.0.0.1:3009\n');
  });
  createNodeHttpServer(vault).listen(3010, '127.0.0.1', () => {
    process.stdout.write('BuyerVaultService (PCI boundary) listening on http://127.0.0.1:3010\n');
  });
  createNodeHttpServer(wallet).listen(3011, '127.0.0.1', () => {
    process.stdout.write('WalletService listening on http://127.0.0.1:3011\n');
  });
  process.stdout.write(
    'Start Caddy (`caddy run --config ./Caddyfile`) or nginx (`nginx -c "$PWD/nginx.conf"`) to expose :8080.\n',
  );
}
