/**
 * @file `LanePayments`, `LanePaymentsConfig`, and `createLanePayments`: the root object and factory that builds the
 * thin Connect client from the merchant config. Contains no server engine or store logic.
 */

import {HttpLineItems, type LaneLineItems} from '../line-items/line-items.js';
import {disputeContestToProto, disputeReceiptFromProto, type SubmitDisputeEvidenceInput, type SubmitDisputeEvidenceResult} from '../checkout/delivery.js';
import {HttpIdentities, type CallerIdentity, type LaneIdentities, type ResolveCaller} from '../checkout/identities.js';
import {savedCardFromProto, type SavedCard} from '../checkout/payment-methods.js';
import {MERCHANT_SIGNING_JWKS_PATH} from '../definitions.js';
import type {McpToolResult} from '../lib/common.js';
import type {LaneKeyPair} from '../lib/crypto.js';
import type {PaymentMethodRail, SavePaymentMethodMode} from '../lib/proto.js';
import type {AP2Mandate, PersistedMandateRecord} from '../mandates/mandate.js';
import {hookSigner, keySigner, managedSigner, type SignerConfig} from '../signer/signers.js';
import {resolveEnvCredentials, type RequestHeaders} from '../transport/auth.js';
import {channelFor, processorClients, type ProcessorClients} from '../transport/connect.js';
import {checkProvider, LANE_PROCESSOR, LANE_WALLET, type Provider} from '../transport/providers.js';
import type {WebhooksConfig} from '../webhooks/verify-webhook.js';
import {answered, bindActor, ToolContracts, type LaneClient} from './base.js';
import {CallerClient, MerchantClient} from './clients.js';
import {capabilityOf, registerTools, type Ap2Capability} from './discovery.js';
import {hasExplicitResource, merchantConfigFrom, type MerchantConfig, type MerchantConfigInput} from './merchant.js';
import {paidTool, type PaidToolDefinition, type PaidToolHandler} from './paid-tool.js';
import type {ResolveBillingSession} from './session-cart.js';
import {tool, type ToolDefinition, type ToolHandler} from './tool.js';
import {webhooksThrough, type LaneWebhooks} from './webhooks.js';

/**
 * The config of `createLanePayments`. It names the merchant, the processor, optional per-server `clientId` and
 * `clientSecret` credentials (which automatically fall back to `LANE_CLIENT_ID` and `LANE_CLIENT_SECRET`), custom
 * `headers`, the wallets, and one way to sign. The processor fixes the rest: the store, the issuer keys and the hosted
 * checkout.
 */
export type LanePaymentsConfig<Ctx = unknown> = {
  /**
   * Optional per-server client ID (`mcpc_…`) sent with `clientSecret` as HTTP Basic auth on every outbound processor
   * RPC. Automatically reads `LANE_CLIENT_ID` from the environment when omitted.
   */
  clientId?: string;
  /**
   * Optional per-server client secret (`mcps_test_…` or `mcps_live_…`) sent with `clientId` as HTTP Basic auth on every
   * outbound processor RPC. Automatically reads `LANE_CLIENT_SECRET` from the environment when omitted.
   */
  clientSecret?: string;
  /**
   * Optional custom HTTP headers (a static object or per-request sync/async function) sent on every outbound processor
   * RPC — for example `{'x-api-key': ...}` or dynamic auth headers for third-party processors. Entries with `undefined`
   * values are omitted.
   */
  headers?: RequestHeaders;
  /** The processor to call: a processor entry of `defineProvider`. Default: `LANE_PROCESSOR`. */
  provider?: Provider;
  /**
   * The wallets whose approval tool a `payment_required` handoff may name: wallet entries of `defineProvider`, each
   * with its own tool. `startBillingSession` refuses a handoff that names another tool. Default: `[LANE_WALLET]`.
   */
  wallets?: readonly Provider[];
  /**
   * The merchant identity and resources (`MerchantConfig.create({resource, resources?, ...})`). Declare the resource
   * here or in `resource`; the SDK never derives it from a request header.
   */
  merchant?: MerchantConfig | MerchantConfigInput;
  /** The Lane merchant id (`mch_...`), merged into `merchant`. With Lane's signer, it names the key set Lane publishes for the merchant. */
  merchantId?: string;
  /**
   * The public URL where the merchant serves `exportPublicJwks(signingKeys)`, merged into `merchant`. Only with
   * `signingKeys`; with any other signer `createLanePayments` refuses it. Default: `MERCHANT_SIGNING_JWKS_PATH` on
   * the origin of the resource.
   */
  signingJwksUri?: URL;
  /**
   * The canonical public MCP resource URL, merged into `merchant` and sent in `x-lane-resource` on every outbound
   * processor RPC. Optional for sandbox keys (defaults to a sandbox resource when omitted).
   */
  resource?: URL;
  /**
   * The merchant's signing key pairs; the SDK signs with them in the merchant process. Index 0 signs; every pair stays
   * published, so a rotation needs no downtime. Do not combine with `signer`.
   */
  signingKeys?: LaneKeyPair | readonly LaneKeyPair[];
  /**
   * The merchant's signing hook, for a key that the SDK never holds. The SDK builds each JWS and calls only
   * `signer.sign`. Do not combine with `signingKeys`. With neither, Lane signs.
   */
  signer?: SignerConfig;
  /** Answers the authenticated caller of a tool call from the merchant's request context. */
  resolveCaller?: ResolveCaller<Ctx>;
  /** Optional default billing session resolver (`sessionId`, `Checkout`, `BillingSession`, or `BillingSessionRef`) for `lane.tool` and `lane.paidTool`. */
  resolveBillingSession?: ResolveBillingSession<Ctx>;
  /** A `fetch` to use in place of the global one for every request to the processor. */
  fetchImpl?: typeof fetch;
  /**
   * The payment rails the handoff offers, sent on each `startBillingSession` that names none. Default: `['wallet',
   * 'hosted_card']`; `['wallet']` drops the hosted card form.
   */
  paymentMethods?: readonly PaymentMethodRail[];
  /** Whether the hosted checkout offers to save the card, sent on each `startBillingSession` that names none. Default: `optional`. */
  savePaymentMethod?: SavePaymentMethodMode;
  /** The signing secrets of the merchant's webhook endpoints and their handlers, for `lane.webhooks`. */
  webhooks?: WebhooksConfig;
};

/**
 * The members of a `LanePayments` that act for the merchant and take no caller: the merchant, the line item catalog,
 * the identities, the cards on file, the disputes and the webhook entry point.
 */
export type LaneMembers = {
  readonly merchant: MerchantConfig;
  readonly lineItems: LaneLineItems;
  readonly identities: LaneIdentities;
  readonly paymentMethods: {
    list(customerId: string): Promise<readonly SavedCard[]>;
    detach(cardId: string): Promise<void>;
  };
  readonly disputes: {
    submitEvidence(disputeId: string, input: SubmitDisputeEvidenceInput): Promise<SubmitDisputeEvidenceResult>;
    accept(disputeId: string, reason?: string): Promise<SubmitDisputeEvidenceResult>;
  };
  readonly webhooks: LaneWebhooks;
};

let open: <Ctx>(
  members: LaneMembers,
  client: LaneClient,
  resolveCaller: ResolveCaller<Ctx> | undefined,
  resolveBillingSession: ResolveBillingSession<Ctx> | undefined,
) => LanePayments<Ctx>;

const registerToolContract = (
  client: LaneClient,
  definition: {name: string; description?: string; inputSchema?: Record<string, unknown>; annotations?: Record<string, unknown>},
): void => {
  const {name, description, inputSchema, annotations} = definition;
  registerTools(client, [
    {name, ...(description !== undefined ? {description} : {}), ...(inputSchema ? {inputSchema} : {}), ...(annotations ? {annotations} : {})},
  ]);
};

const WithMembers = class {} as new () => LaneMembers;

/**
 * The root object that `createLanePayments` answers. It holds the merchant-level members, and binds a client to an
 * actor: `as` to a caller, `fromContext` to the caller that `resolveCaller` answers for a request context, and
 * `asMerchant` to the merchant. The service clients stay in a private field, so a `{...lane}` copy runs nothing.
 */
export class LanePayments<Ctx = unknown> extends WithMembers {
  #client!: LaneClient;
  #resolveCaller?: ResolveCaller<Ctx>;
  #resolveBillingSession?: ResolveBillingSession<Ctx>;

  private constructor() {
    super();
  }

  static {
    open = <C>(
      members: LaneMembers,
      client: LaneClient,
      resolveCaller: ResolveCaller<C> | undefined,
      resolveBillingSession: ResolveBillingSession<C> | undefined,
    ) => {
      const lane = Object.assign(new LanePayments<C>(), members);
      lane.#client = client;
      lane.#resolveCaller = resolveCaller;
      lane.#resolveBillingSession = resolveBillingSession;
      return lane;
    };
  }

  /**
   * Answers the client of `caller`. A missing or invalid caller is no error here: each operation answers
   * `ap2_caller_unauthenticated`.
   */
  as(caller: CallerIdentity | null | undefined): CallerClient {
    return bindActor(new CallerClient(), this.#client, () => caller);
  }

  /**
   * Answers the client of the caller that the merchant's `resolveCaller` answers for `ctx`. It calls `resolveCaller`
   * on the first operation, once, and keeps the answer.
   */
  fromContext(ctx: Ctx): CallerClient {
    const resolveCaller = this.#resolveCaller;
    return bindActor(new CallerClient(), this.#client, () => (resolveCaller ? resolveCaller(ctx) : null));
  }

  /** Answers the client that acts as the merchant, with no owner check, for trusted merchant background work. */
  asMerchant(): MerchantClient {
    return bindActor(new MerchantClient(), this.#client, 'merchant');
  }

  /**
   * Optional. The AP2 capability a merchant MAY declare under `capabilities.experimental["lane/ap2"]`. By default a
   * merchant declares none: the first paid-tool response carries the payment instructions.
   */
  capability(): Ap2Capability {
    return capabilityOf(this.#client);
  }

  /**
   * Registers the contract hash of each tool the server lists in `tools/list`. A paid call refuses with
   * `ap2_tool_revision_changed` when its mandate names a contract that differs from the registered one. Call again
   * when the tools change.
   */
  registerTools(tools: readonly ({name: string} & Record<string, unknown>)[]): void {
    registerTools(this.#client, tools);
  }

  /**
   * Wraps a fixed-price paid tool, and answers the handler `(args, extra) => Promise<McpToolResult>` to pass to any
   * MCP server library. Registers the contract hash of the tool, authorizes the fixed price before running `handler`,
   * normalizes plain string/JSON returns to `McpToolResult`, bills the fixed line, and closes with delivery proof (or
   * cancels on error). For variable pricing, recurring subscriptions, budget-only envelopes, or multi-tool billing
   * sessions, use `lane.tool` with `ctx.startBillingSession`.
   */
  paidTool<Args>(definition: PaidToolDefinition<Args, Ctx>, handler: PaidToolHandler<Args>): (args: Args, extra: Ctx) => Promise<McpToolResult> {
    registerToolContract(this.#client, definition);
    return paidTool((extra: Ctx) => this.fromContext(extra), definition, handler, this.#resolveBillingSession);
  }

  /**
   * Wraps a flexible MCP tool and registers its contract hash. The handler runs immediately with a unified
   * `BillingSession` handle and can stage line items (`ctx.emitLineItem`), inspect status (`ctx.sessionStatus`),
   * start or resume buyer authorization on demand (`ctx.startBillingSession`), run metered steps (`ctx.chargeStep`),
   * emit charges or recurring subscriptions (`ctx.emitCharge` / `ctx.emitCharges` / `ctx.billFixedLines`), adjust
   * variable pricing (`ctx.updatePricing`), or settle (`ctx.close`, `ctx.cancel`, `ctx.reverse`, `ctx.updateReceipt`,
   * `ctx.cancelSubscription`). Plain string and JSON returns are wrapped into `McpToolResult`.
   */
  tool<Args>(definition: ToolDefinition<Args, Ctx>, handler: ToolHandler<Args>): (args: Args, extra: Ctx) => Promise<McpToolResult> {
    registerToolContract(this.#client, definition);
    return tool((extra: Ctx) => this.fromContext(extra), definition, handler, this.#resolveBillingSession);
  }

  /**
   * Signs a mandate of the merchant's own, such as a subclass of `AP2Mandate` with `defineMandateExtension`
   * extensions, with the way to sign of the config: `signingKeys`, the `signer` hook, or Lane's signer. It checks the
   * extensions of the mandate class first, keeps the JWS on `mandate.jws` and answers the record. Lane's signer signs
   * only the four mandates of Lane's operations and refuses any other kind with `TypeError` before it sends a request.
   * The record does not store the mandate.
   */
  async signMandate(mandate: AP2Mandate): Promise<PersistedMandateRecord> {
    mandate.validateExtensions();
    mandate.jws = await this.#client.signer.sign(mandate);
    return mandate.toRecord();
  }
}

/** Answers a `LanePayments` with `members` over the internals `client`. `createLanePayments` calls it. */
export function lanePayments<Ctx>(
  members: LaneMembers,
  client: LaneClient,
  resolveCaller?: ResolveCaller<Ctx>,
  resolveBillingSession?: ResolveBillingSession<Ctx>,
): LanePayments<Ctx> {
  return open(members, client, resolveCaller, resolveBillingSession);
}

/** `lane.paymentMethods`: the cards on file by customer id, one service call each. */
export function paymentMethodsThrough(rpc: ProcessorClients): LaneMembers['paymentMethods'] {
  return {
    async list(customerId) {
      const res = await rpc.paymentMethod.listCustomerPaymentMethods({customerId});
      return answered(res.outcome).value.paymentMethods.map(savedCardFromProto);
    },
    async detach(cardId) {
      answered((await rpc.paymentMethod.detachPaymentMethod({cardId})).outcome);
    },
  };
}

/** `lane.disputes`: the answer of the merchant to a dispute, one service call each. Lane hashes the evidence. */
export function disputesThrough(rpc: ProcessorClients): LaneMembers['disputes'] {
  const accept = async (disputeId: string, reason?: string) =>
    disputeReceiptFromProto(answered((await rpc.dispute.acceptDispute({disputeId, reason})).outcome).value);
  return {
    async submitEvidence(disputeId, input) {
      if (input.action === 'accept') return accept(disputeId, input.reason);
      const {action: _, ...contest} = input;
      return disputeReceiptFromProto(answered((await rpc.dispute.submitDisputeEvidence(disputeContestToProto(disputeId, contest))).outcome).value);
    },
    accept,
  };
}

function walletsOf(wallets: readonly Provider[]): readonly Provider[] {
  if (!Array.isArray(wallets)) throw new TypeError('createLanePayments takes `wallets` as a list of wallet entries');
  const tools = new Map<string, number>();
  for (const [i, w] of wallets.entries()) {
    const tool = checkProvider(w, `wallets[${i}]`, 'wallet').wallet!.approvalMcpTool;
    if (tools.has(tool)) throw new TypeError(`wallets[${i}].wallet.approval_mcp_tool repeats the tool of wallets[${tools.get(tool)}]`);
    tools.set(tool, i);
  }
  return Object.freeze([...wallets]);
}

/**
 * Builds one `LanePayments` thin client of the processor `provider` (default: `LANE_PROCESSOR`). The merchant chooses
 * one way to sign: the processor's signer (default), `signingKeys`, or the `signer` hook. Every mode calls the
 * `mcp_payments.processor.v1` services of the processor over the channel that `channelFor` opens:
 *
 * | Signer | Channel | Mode |
 * | --- | --- | --- |
 * | the processor (no `signer`, no `signingKeys`) | the processor signs with `MandateSigningService.SignMandate` and in each rpc | `managed` |
 * | the merchant (`signingKeys` or `signer`) | the processor answers `SigningRequired` and the client signs locally | `self_managed` |
 *
 * When `signingKeys` or `signer` is set, the processor prepares unsigned canonical mandate claims and returns
 * `SigningRequired`; the client signs locally (private keys never leave the merchant process) and resubmits the
 * compact JWSs. The provider fixes the rest in both modes: the processor, its issuer keys, its hosted card form and
 * its base URL. `wallets` (default: `[LANE_WALLET]`) names the wallets whose approval tool a handoff may name.
 * `clientId` and `clientSecret` (defaulting to `LANE_CLIENT_ID` and `LANE_CLIENT_SECRET` from the environment) attach
 * `authorization: Basic <base64(clientId:clientSecret)>`, and `headers` attaches custom static or dynamic HTTP headers
 * on every outbound RPC.
 *
 * A merchant `signer` is a plain signing hook (`SignerConfig`); the SDK refuses one with no `sign` function, a blank
 * `kid`, an `alg` outside `ES256`, `EdDSA` and `RS256`, or a `signingJwksUri` that is not https. Also refused:
 * malformed or half-specified `clientId`/`clientSecret` or `headers`, `signingKeys` together with `signer`,
 * `signingJwksUri` without `signingKeys`, a `provider` that `channelFor` refuses (one that is not a processor too), and
 * a `wallets` entry that is not a wallet, that `checkProvider` refuses or that repeats the approval tool of another,
 * with a `TypeError` that names its field. The function reads only the fields of `LanePaymentsConfig`, and ignores
 * every other field.
 */
export function createLanePayments<Ctx = unknown>(config: LanePaymentsConfig<Ctx> = {}): LanePayments<Ctx> {
  if (!config || typeof config !== 'object') {
    throw new TypeError('createLanePayments requires a configuration object');
  }
  const {
    clientId,
    clientSecret,
    headers,
    merchant,
    merchantId,
    signingJwksUri,
    resource,
    signingKeys,
    signer,
    resolveCaller,
    resolveBillingSession,
    fetchImpl,
    paymentMethods,
    savePaymentMethod,
    webhooks,
  } = config;
  const provider = config.provider ?? LANE_PROCESSOR;
  const explicitResource = hasExplicitResource({merchant, resource});
  const defaultResource = explicitResource
    ? undefined
    : new URL('/sandbox/mcp', checkProvider(provider, 'provider', 'processor').baseUrl);
  const merchantConfig = merchantConfigFrom({merchant, merchantId, signingJwksUri, resource}, defaultResource);
  const credentials = resolveEnvCredentials({
    ...(clientId !== undefined ? {clientId} : {}),
    ...(clientSecret !== undefined ? {clientSecret} : {}),
  });
  const transport = channelFor(provider, {
    ...credentials,
    ...(explicitResource ? {resource: merchantConfig.resource} : {}),
    headers,
    fetchImpl,
  });
  const wallets = walletsOf(config.wallets ?? [LANE_WALLET]);
  if (merchantConfig.signingJwksUri && !signingKeys) {
    throw new TypeError('createLanePayments takes `signingJwksUri` only with `signingKeys`: it names where the merchant serves those keys');
  }
  if (signingKeys && !explicitResource && !merchantConfig.signingJwksUri) {
    throw new TypeError('createLanePayments with `signingKeys` requires `resource` or `signingJwksUri`');
  }
  if (signingKeys && signer) {
    throw new TypeError('createLanePayments takes `signingKeys` and `signer` as two sources for one signer; pass one');
  }
  const rpc = processorClients(transport);
  const activeSigner = signer
    ? hookSigner(signer)
    : signingKeys
      ? keySigner(signingKeys, merchantConfig.signingJwksUri ?? new URL(MERCHANT_SIGNING_JWKS_PATH, merchantConfig.resource))
      : managedSigner({rpc, provider, merchantId: merchantConfig.merchantId, signingJwksUri: merchantConfig.signingJwksUri});
  const mode = activeSigner.mode;
  return lanePayments(
    {
      merchant: merchantConfig,
      lineItems: new HttpLineItems(transport),
      identities: new HttpIdentities(transport),
      paymentMethods: paymentMethodsThrough(rpc),
      disputes: disputesThrough(rpc),
      webhooks: webhooksThrough(rpc, webhooks),
    },
    {
      merchant: merchantConfig,
      ...(explicitResource ? {explicitResource: true} : {}),
      provider,
      wallets,
      rpc,
      toolContracts: new ToolContracts(),
      ...(paymentMethods?.length ? {paymentMethods: [...new Set(paymentMethods)]} : {}),
      ...(savePaymentMethod ? {savePaymentMethod} : {}),
      signer: activeSigner,
      ...(mode === 'self_managed' ? {clientSigning: true} : {}),
    },
    resolveCaller,
    resolveBillingSession,
  );
}
