/**
 * @file Topology 1: Single-port multiplexing. One Connect router mounts the three processor services on a single HTTP
 * server and port (`:3009`), and the same port serves the wallet `CheckoutService` at each `checkout_url`
 * (`/checkouts/<token>/<rpc>`). Every other RPC dispatches by its protobuf service path prefix
 * (`/<package>.<Service>/<Method>`).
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

/** Builds one Fetch handler that serves the processor services and the wallet service on a single port. */
export async function createSinglePortServer(options: ProcessorTemplateOptions) {
  const {providerJson, guard, services, checkoutUrlOf, openCheckoutToken} = await createProcessorServices(options);
  const processor = mountConnectFetch(
    (router) => {
      router.service(CheckoutService, services.processorSession);
      router.service(BillingService, services.processorBilling);
      router.service(DisputeService, services.processorDispute);
    },
    [guard],
  );
  const wallet = mountWalletCheckoutFetch(services.walletCheckout, openCheckoutToken);
  const handler: FetchHandler = (request) => (new URL(request.url).pathname.startsWith('/checkouts/') ? wallet(request) : processor(request));
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init))) as typeof fetch;
  return {providerJson, handler, fetch: fetchImpl, checkoutUrlOf};
}

const isEntrypoint = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  const port = Number(process.env.PORT ?? 3009);
  const apiKey = process.env.PROCESSOR_API_KEY ?? 'dev-processor-key';
  const {handler} = await createSinglePortServer({auth: {type: 'bearer_api_key', apiKey}, baseUrl: `http://127.0.0.1:${port}`});
  createNodeHttpServer(handler).listen(port, '127.0.0.1', () => {
    process.stdout.write(`Single-port multi-service processor listening on http://127.0.0.1:${port}\n`);
  });
}
