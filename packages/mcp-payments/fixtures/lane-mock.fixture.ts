import {create, type DescService} from '@bufbuild/protobuf';
import {timestampFromMs} from '@bufbuild/protobuf/wkt';
import {createConnectRouter, createRouterTransport, type ConnectRouter, type Interceptor, type ServiceImpl, type Transport} from '@connectrpc/connect';
import {createFetchHandler} from '@connectrpc/connect/protocol';
import {PROOF_EVIDENCE, disputeFileFromProto, type DisputeContest} from '../src/checkout/delivery.js';
import {AttributionStatus, DisputeEvidenceStatus, type SubmitDisputeEvidenceRequest} from '@getonlane/mcp-payments-proto/processor/v1';
import {DisputeService, PaymentMethodService} from '@getonlane/mcp-payments-proto/processor/v1';
import {LANE_PROCESSOR} from '../src/transport/providers.js';
import type {SavedCard} from '../src/checkout/payment-methods.js';
import {registry} from './proto-registry.fixture.js';

export const LANE_SERVICES: readonly DescService[] = [...registry].filter(
  (d): d is DescService => d.kind === 'service' && d.typeName.startsWith('mcp_payments.'),
);

export type Sent = {url: string; method: string; headers: Headers};

export type Served = {rpc: string; request: Record<string, unknown>; response?: Record<string, unknown>};

export type LaneMockRegistrar = {service<S extends DescService>(service: S, impl: Partial<ServiceImpl<S>>): LaneMockRegistrar};

export type LaneMock = {
  transport: Transport;
  fetch: typeof fetch;
  fetchOr(other: typeof fetch): typeof fetch;
  sent: Sent[];
  calls: Served[];
};

export function laneMock(serve: (registrar: LaneMockRegistrar) => unknown = () => undefined, api: string = new URL(LANE_PROCESSOR.baseUrl).origin): LaneMock {
  const overrides = new Map<string, Record<string, unknown>>();
  const registrar: LaneMockRegistrar = {
    service(service, impl) {
      overrides.set(service.typeName, {...overrides.get(service.typeName), ...impl});
      return registrar;
    },
  };
  serve(registrar);
  const calls: Served[] = [];
  const record: Interceptor = (next) => async (req) => {
    const call: Served = {rpc: req.method.name, request: req.message as Record<string, unknown>};
    calls.push(call);
    const res = await next(req);
    if (!res.stream) call.response = res.message as Record<string, unknown>;
    return res;
  };
  const routes = (router: ConnectRouter) => {
    for (const service of LANE_SERVICES) {
      const own = overrides.get(service.typeName) ?? {};
      const impl = Object.fromEntries(service.methods.map((m) => [m.localName, own[m.localName] ?? (async () => create(m.output))]));
      router.service(service, impl as unknown as Partial<ServiceImpl<DescService>>);
    }
  };
  const router = createConnectRouter({interceptors: [record]});
  routes(router);
  const handlers = new Map(router.handlers.map((h) => [h.requestPath, createFetchHandler(h)]));
  const sent: Sent[] = [];
  const fetchOr = (other: typeof fetch): typeof fetch =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const handler = url.origin === api ? handlers.get(url.pathname) : undefined;
      if (!handler) return other(input, init);
      sent.push({url: req.url, method: req.method, headers: req.headers});
      return handler(req);
    }) as typeof fetch;
  return {
    transport: createRouterTransport(routes, {router: {interceptors: [record]}}),
    fetch: fetchOr((async () => new Response('no route', {status: 404})) as typeof fetch),
    fetchOr,
    sent,
    calls,
  };
}

export function contestOf(req: SubmitDisputeEvidenceRequest): DisputeContest {
  const files = req.files.map((f, i) => disputeFileFromProto(f, `files[${i}]`));
  return {summary: req.summary, evidence: PROOF_EVIDENCE.fromProto(req.evidence, 'evidence'), ...(files.length > 0 ? {files} : {})};
}

export type ProcessorCall = {
  rpc: 'submitDisputeEvidence' | 'acceptDispute' | 'listCustomerPaymentMethods' | 'detachPaymentMethod';
  id: string;
  idempotencyKey?: string;
  contest?: DisputeContest;
  reason?: string;
};

export function laneProcessorRoutes(calls: ProcessorCall[], cards: readonly SavedCard[] = []) {
  const receipt = (disputeId: string, status: DisputeEvidenceStatus) => ({
    outcome: {
      case: 'receipt' as const,
      value: {disputeId, status, attributionStatus: AttributionStatus.VERIFIED, receivedAt: timestampFromMs(Date.parse('2026-12-08T18:00:00.000Z'))},
    },
  });
  return (registrar: LaneMockRegistrar) =>
    registrar
      .service(DisputeService, {
        submitDisputeEvidence: async (req) => {
          calls.push({rpc: 'submitDisputeEvidence', id: req.disputeId, idempotencyKey: req.idempotencyKey, contest: contestOf(req)});
          return receipt(req.disputeId, DisputeEvidenceStatus.SUBMITTED);
        },
        acceptDispute: async (req) => {
          calls.push({rpc: 'acceptDispute', id: req.disputeId, idempotencyKey: req.idempotencyKey, ...(req.reason !== undefined ? {reason: req.reason} : {})});
          return receipt(req.disputeId, DisputeEvidenceStatus.ACCEPTED);
        },
      })
      .service(PaymentMethodService, {
        listCustomerPaymentMethods: async (req) => {
          calls.push({rpc: 'listCustomerPaymentMethods', id: req.customerId});
          return {outcome: {case: 'list', value: {paymentMethods: cards.map((c) => ({...c}))}}};
        },
        detachPaymentMethod: async (req) => {
          calls.push({rpc: 'detachPaymentMethod', id: req.cardId});
          return {outcome: {case: 'detached', value: {}}};
        },
      });
}
