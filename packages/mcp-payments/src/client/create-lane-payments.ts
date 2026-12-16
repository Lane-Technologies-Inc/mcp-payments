/**
 * @file `LanePayments`, `LanePaymentsConfig`, and `createLanePayments`: the root object and factory that builds the
 * thin Connect client from the merchant config. Contains no server engine or store logic.
 */

import {HttpLineItems, type LaneLineItems} from '../line-items/line-items.js';
import {disputeContestToProto, disputeReceiptFromProto, type SubmitDisputeEvidenceInput, type SubmitDisputeEvidenceResult} from '../checkout/delivery.js';
import {HttpIdentities, type CallerIdentity, type LaneIdentities, type ResolveCaller} from '../checkout/identities.js';
import {MERCHANT_SIGNING_JWKS_PATH} from '../definitions.js';
import type {McpToolResult} from '../lib/common.js';
import type {LaneKeyPair} from '../lib/crypto.js';
import type {AP2Mandate, PersistedMandateRecord} from '../mandates/mandate.js';
import {hookSigner, keySigner, managedSigner, type SignerConfig} from '../signer/signers.js';
import {resolveEnvCredentials, type RequestHeaders} from '../transport/auth.js';
import {channelFor, processorClients, type ProcessorClients} from '../transport/connect.js';
import {checkProvider, HOSTED_CARD_CHECKOUT, LANE_PROCESSOR, LANE_WALLET, type PaymentMethod, type Provider} from '../transport/providers.js';
import type {WebhooksConfig} from '../webhooks/verify-webhook.js';
import {answered, bindActor, type LaneClient} from './base.js';
import {CallerClient, MerchantClient} from './clients.js';
import {capabilityOf, listedToolContractHash, type Ap2Capability} from './discovery.js';
import {hasExplicitResource, merchantConfigFrom, type MerchantConfig} from './merchant.js';
import {checkedPaymentMethods, narrowedPaymentMethods} from './payment-methods.js';
import {paidTool, type PaidToolDefinition, type PaidToolHandler} from './paid-tool.js';
import type {CancelCheckoutResult, CloseCheckoutResult} from './settlement.js';
import {
  SharedCart,
  mcpCallId,
  releaseShared,
  sharedToolOf,
  variablePaidTool,
  type VariableBudget,
  type VariablePaidToolDefinition,
  type VariablePaidToolHandler,
} from './variable-paid-tool.js';
import {VariablePrice} from '../line-items/prices.js';
import {tool, type ToolDefinition, type ToolHandler} from './tool.js';
import {webhooksThrough, type LaneWebhooks} from './webhooks.js';

/**
 * The config of `createLanePayments`. It names the merchant, the processor, optional per-server `clientId` and
 * `clientSecret` credentials (which automatically fall back to `LANE_CLIENT_ID` and `LANE_CLIENT_SECRET`), custom
 * `headers`, the supported payment methods, and one way to sign. The processor fixes the rest: the store, the issuer keys and the hosted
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
   * The payment methods that the merchant accepts: `LANE_WALLET`, `HOSTED_CARD_CHECKOUT` and other wallet entries of
   * `defineProvider` that the processor registers. Lane signs them into every cart, and the processor refuses an
   * approval from any other wallet. A paid tool or a freeze can narrow the list, never widen it. Default:
   * `[LANE_WALLET, HOSTED_CARD_CHECKOUT]`, without `HOSTED_CARD_CHECKOUT` when the processor hosts no wallet.
   */
  supportedPaymentMethods?: readonly PaymentMethod[];
  /** The Lane merchant id (`mch_...`). With Lane's signer, it names the key set Lane publishes for the merchant. */
  merchantId?: string;
  /**
   * The public URL where the merchant serves `exportPublicJwks(signingKeys)`. Only with `signingKeys`; with any other
   * signer `createLanePayments` refuses it. Default: `MERCHANT_SIGNING_JWKS_PATH` on the origin of the resource.
   */
  signingJwksUri?: URL;
  /**
   * The canonical public MCP resource URL, sent in `x-lane-resource` on every outbound processor RPC. Optional for
   * sandbox keys: with neither `resource` nor `resources`, the SDK uses the sandbox resource of the provider. The SDK
   * never derives it from a request header.
   */
  resource?: URL;
  /** Every canonical public MCP resource URL that this server hosts, after `resource` when both are set. */
  resources?: readonly URL[];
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
  /**
   * Answers the id of one tool call from the merchant's request context; a variable paid tool keys its charge by it,
   * so a retry of the call bills once. Default: the `sessionId` and `requestId` of an MCP request handler context.
   * Without a session id, as on a stateless transport, the default answers no id and each call bills under a random
   * key, so a retry bills again; answer an id that the client repeats on a retry to dedupe there.
   */
  resolveCallId?: (ctx: Ctx) => string | undefined;
  /**
   * The budget of the one cart per caller that every variable-price `lane.paidTool` shares: the buyer approves it
   * once, and each call draws on it. Default: `{maximumTotalCents: 1000}`.
   */
  variableBudget?: VariableBudget;
  /** A `fetch` to use in place of the global one for every request to the processor. */
  fetchImpl?: typeof fetch;
  /** The signing secrets of the merchant's webhook endpoints and their handlers, for `lane.webhooks`. */
  webhooks?: WebhooksConfig;
};

/**
 * The members of a `LanePayments` that act for the merchant and take no caller: the merchant, the line item catalog,
 * the identities, the disputes and the webhook entry point.
 */
export type LaneMembers = {
  readonly merchant: MerchantConfig;
  readonly lineItems: LaneLineItems;
  readonly identities: LaneIdentities;
  readonly disputes: {
    submitEvidence(disputeId: string, input: SubmitDisputeEvidenceInput): Promise<SubmitDisputeEvidenceResult>;
    accept(disputeId: string, reason?: string): Promise<SubmitDisputeEvidenceResult>;
  };
  readonly webhooks: LaneWebhooks;
};

/** What a `LanePayments` takes beside its members and internals: how it resolves the caller and the call id, and its shared cart. */
type LaneOptions<Ctx> = {
  resolveCaller?: ResolveCaller<Ctx>;
  resolveCallId?: (ctx: Ctx) => string | undefined;
  variableBudget?: VariableBudget;
};

let open: <Ctx>(members: LaneMembers, client: LaneClient, options: LaneOptions<Ctx>) => LanePayments<Ctx>;

const contractHashOf = (
  client: LaneClient,
  definition: {name: string; description?: string; inputSchema?: Record<string, unknown>; annotations?: Record<string, unknown>},
): string => {
  const {name, description, inputSchema, annotations} = definition;
  return listedToolContractHash(client.merchant.resource, {
    name,
    ...(description !== undefined ? {description} : {}),
    ...(inputSchema ? {inputSchema} : {}),
    ...(annotations ? {annotations} : {}),
  });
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
  #callIdOf!: (ctx: Ctx) => string | undefined;
  #cart!: SharedCart;

  private constructor() {
    super();
  }

  static {
    open = <C>(members: LaneMembers, client: LaneClient, options: LaneOptions<C>) => {
      const lane = Object.assign(new LanePayments<C>(), members);
      lane.#client = client;
      lane.#resolveCaller = options.resolveCaller;
      lane.#callIdOf = options.resolveCallId ?? mcpCallId;
      lane.#cart = new SharedCart(options.variableBudget);
      return lane;
    };
  }

  /**
   * Answers the client of `caller`. A missing or invalid caller is no error here: each operation answers
   * `caller_unauthenticated`.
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
   * Wraps a paid tool, and answers the handler `(args, extra) => Promise<McpToolResult>` to pass to any MCP server
   * library. Binds the contract hash of the tool and normalizes plain string/JSON returns to `McpToolResult`.
   *
   * A fixed price (integer cents or `price.fixed`) freezes one cart per call, whose quote id derives from the tool
   * name and the arguments: it authorizes the price before running `handler`, bills the fixed line, and closes with
   * delivery proof (or cancels on error).
   *
   * A `price.metered` or `price.variable` price adds one line (and one more for a `callFee`), bound to the contract
   * hash of this tool, to the one cart per caller that every such paid tool of this `LanePayments` shares under
   * `variableBudget`. The buyer approves the cart once; each call then draws its units or what the handler reports with
   * `call.charge` on the lines of its tool, each charge with the proof hash of the call output (or `call.evidence`), and
   * the checkout stays open until the budget cannot pay for the least call or `lane.release(caller)` closes it. Each
   * close attests the charge proof list of the checkout. Register every such paid tool before the first call. For recurring subscriptions, budget-only envelopes or custom quotes, use
   * `lane.tool` or a `Quote` handle.
   */
  paidTool<Args>(definition: VariablePaidToolDefinition, handler: VariablePaidToolHandler<Args>): (args: Args, extra: Ctx) => Promise<McpToolResult>;
  paidTool<Args>(definition: PaidToolDefinition<Args>, handler: PaidToolHandler<Args>): (args: Args, extra: Ctx) => Promise<McpToolResult>;
  paidTool<Args>(
    definition: PaidToolDefinition<Args> | VariablePaidToolDefinition,
    handler: PaidToolHandler<Args> | VariablePaidToolHandler<Args>,
  ): (args: Args, extra: Ctx) => Promise<McpToolResult> {
    const contractHash = contractHashOf(this.#client, definition);
    const clientOf = (extra: Ctx) => this.fromContext(extra);
    if (definition.supportedPaymentMethods !== undefined) {
      const {provider, supportedPaymentMethods} = this.#client;
      narrowedPaymentMethods(supportedPaymentMethods, definition.supportedPaymentMethods, 'supportedPaymentMethods', `lane.paidTool "${definition.name}"`, provider);
    }
    if (definition.price instanceof VariablePrice) {
      const tool = sharedToolOf(definition as VariablePaidToolDefinition, contractHash);
      this.#cart.add(tool);
      return variablePaidTool(clientOf, this.#callIdOf, this.#cart, tool, handler as VariablePaidToolHandler<Args>);
    }
    return paidTool(clientOf, definition as PaidToolDefinition<Args>, handler as PaidToolHandler<Args>, contractHash);
  }

  /**
   * Closes the shared checkout of the variable paid tools of `caller` with a receipt, or cancels it while it awaits
   * approval; the next call of a variable paid tool freezes a new cart, which needs a new approval. Answers
   * `checkout_not_approved` when the caller has no open shared checkout.
   */
  async release(caller: CallerIdentity): Promise<CloseCheckoutResult | CancelCheckoutResult> {
    return releaseShared(this.as(caller), this.#cart);
  }

  /**
   * Wraps a flexible MCP tool and binds its contract hash to each `ctx.quote(id).freeze` that names this tool. The
   * handler runs at once and names its quote with `ctx.quote(id)`; it can inspect status (`ctx.quoteStatus`), freeze
   * the quote and start or resume buyer authorization on it (`.freeze`, `.checkout`), run metered steps (`ctx.chargeStep`),
   * emit charges or recurring subscriptions (`ctx.emitCharge` / `ctx.emitCharges` / `ctx.billFixedLines`), adjust
   * variable pricing (`ctx.updatePricing`), or settle (`ctx.close`, `ctx.cancel`, `ctx.reverse`, `ctx.updateReceipt`,
   * `ctx.cancelSubscription`). Plain string and JSON returns are wrapped into `McpToolResult`.
   */
  tool<Args>(definition: ToolDefinition, handler: ToolHandler<Args>): (args: Args, extra: Ctx) => Promise<McpToolResult> {
    const contractHash = contractHashOf(this.#client, definition);
    return tool((extra: Ctx) => this.fromContext(extra), definition, handler, contractHash);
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
export function lanePayments<Ctx>(members: LaneMembers, client: LaneClient, options: LaneOptions<Ctx> = {}): LanePayments<Ctx> {
  return open(members, client, options);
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

function supportedPaymentMethodsOf(methods: readonly PaymentMethod[] | undefined, provider: Provider): readonly PaymentMethod[] {
  if (methods !== undefined) return checkedPaymentMethods(methods, 'supportedPaymentMethods', 'createLanePayments', provider);
  return Object.freeze(provider.processor?.hostedWallet ? [LANE_WALLET, HOSTED_CARD_CHECKOUT] : [LANE_WALLET]);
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
 * its base URL. `supportedPaymentMethods` (default: `[LANE_WALLET, HOSTED_CARD_CHECKOUT]`) names the payment methods
 * that every cart accepts and a handoff may offer.
 * `clientId` and `clientSecret` (defaulting to `LANE_CLIENT_ID` and `LANE_CLIENT_SECRET` from the environment) attach
 * `authorization: Basic <base64(clientId:clientSecret)>`, and `headers` attaches custom static or dynamic HTTP headers
 * on every outbound RPC.
 *
 * A merchant `signer` is a plain signing hook (`SignerConfig`); the SDK refuses one with no `sign` function, a blank
 * `kid`, an `alg` outside `ES256`, `EdDSA` and `RS256`, or a `signingJwksUri` that is not https. Also refused:
 * malformed or half-specified `clientId`/`clientSecret` or `headers`, `signingKeys` together with `signer`,
 * `signingJwksUri` without `signingKeys`, a `provider` that `channelFor` refuses (one that is not a processor too), and
 * a `supportedPaymentMethods` list that is empty or holds an entry that is neither `HOSTED_CARD_CHECKOUT` nor a wallet
 * that `checkProvider` accepts, that repeats another, or that is `HOSTED_CARD_CHECKOUT` for a processor that hosts no
 * wallet, with a `TypeError` that names its field. The function reads only the fields of `LanePaymentsConfig`, and ignores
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
    merchantId,
    signingJwksUri,
    resource,
    resources,
    signingKeys,
    signer,
    resolveCaller,
    resolveCallId,
    variableBudget,
    fetchImpl,
    webhooks,
  } = config;
  const provider = config.provider ?? LANE_PROCESSOR;
  const explicitResource = hasExplicitResource({resource, resources});
  const defaultResource = explicitResource ? undefined : new URL('/sandbox/mcp', checkProvider(provider, 'provider', 'processor').baseUrl);
  const merchantConfig = merchantConfigFrom({resource, resources, merchantId, signingJwksUri}, defaultResource);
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
  const supportedPaymentMethods = supportedPaymentMethodsOf(config.supportedPaymentMethods, provider);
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
      disputes: disputesThrough(rpc),
      webhooks: webhooksThrough(rpc, webhooks),
    },
    {
      merchant: merchantConfig,
      ...(explicitResource ? {explicitResource: true} : {}),
      provider,
      supportedPaymentMethods,
      rpc,
      signer: activeSigner,
      ...(mode === 'self_managed' ? {clientSigning: true} : {}),
    },
    {
      ...(resolveCaller ? {resolveCaller} : {}),
      ...(resolveCallId ? {resolveCallId} : {}),
      ...(variableBudget ? {variableBudget} : {}),
    },
  );
}
