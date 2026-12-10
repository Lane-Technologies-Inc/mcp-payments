/**
 * @file Topology 1: Single-port multiplexing. One Connect router mounts all five processor and wallet services on a
 * single HTTP server and port (`:3009`). Every RPC dispatches by its protobuf service path prefix
 * (`/<package>.<Service>/<Method>`).
 */

import {pathToFileURL} from 'node:url';
import {
  BuyerVaultService,
  ProcessorBillingService,
  ProcessorDisputeService,
  ProcessorSessionService,
  WalletService,
} from '@getonlane/mcp-payments-proto';
import {createNodeHttpServer, createProcessorServices, mountConnectFetch, type ProcessorTemplateOptions} from './services.js';

/** Builds one Connect Fetch handler that serves all five services on a single port. */
export async function createSinglePortServer(options: ProcessorTemplateOptions) {
  const {providerJson, guard, services} = await createProcessorServices(options);
  const handler = mountConnectFetch(
    (router) => {
      router.service(ProcessorSessionService, services.processorSession);
      router.service(ProcessorBillingService, services.processorBilling);
      router.service(BuyerVaultService, services.buyerVault);
      router.service(ProcessorDisputeService, services.processorDispute);
      router.service(WalletService, services.wallet);
    },
    [guard],
  );
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init))) as typeof fetch;
  return {providerJson, handler, fetch: fetchImpl};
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
