/**
 * @file `createLanePayments`, which builds the SDK client of one merchant from its config.
 */

import {HttpLineItems, type LaneLineItems} from '../line-items/line-items.js';
import {disputeContestToProto, disputeReceiptFromProto, type SubmitDisputeEvidenceInput, type SubmitDisputeEvidenceResult} from '../checkout/delivery.js';
import {HttpIdentities, type CallerIdentity, type LaneIdentities, type ResolveCaller} from '../checkout/identities.js';
import {MERCHANT_SIGNING_JWKS_PATH} from '../definitions.js';
import {GuestCaller, SANDBOX_TRY, requestMeta} from './guest.js';
import {sha256Hex} from '../lib/web-crypto.js';
import type {McpToolResult} from '../lib/common.js';
import type {LaneKeyPair} from '../lib/crypto.js';
import type {AP2Mandate, PersistedMandateRecord} from '../mandates/mandate.js';
import {hookSigner, keySigner, managedSigner, type SignerConfig} from '../signer/signers.js';
import {resolveEnvCredentials, sandboxCredentials, type RequestHeaders} from '../transport/auth.js';
import {channelFor, processorClients, type ProcessorClients} from '../transport/connect.js';
import {checkProvider, HOSTED_CARD_CHECKOUT, LANE_PROCESSOR, LANE_WALLET, type PaymentMethod, type Provider} from '../transport/providers.js';
import type {WebhooksConfig} from '../webhooks/verify-webhook.js';
import {answered, bindActor, refusalResult, type LaneClient} from './base.js';
import {CallerClient, MerchantClient} from './clients.js';
import {capabilityOf, listedToolContractText, type Ap2Capability} from './discovery.js';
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
 * The config of `createLanePayments`. The processor fixes what it does not name, which is the store, the issuer keys
 * and the hosted checkout.
 */
export type LanePaymentsConfig<Ctx = unknown> = {
  /**
   * The client id, `mcpc_...`, sent with `clientSecret` as HTTP Basic auth on every processor RPC. Defaults to the
   * `LANE_CLIENT_ID` environment variable.
   */
  clientId?: string;
  /**
   * The client secret, `mcps_test_...` or `mcps_live_...`. Defaults to the `LANE_CLIENT_SECRET` environment variable.
   */
  clientSecret?: string;
  /**
   * Custom HTTP headers for every processor RPC, such as `{'x-api-key': ...}`. Pass an object, or a sync or async
   * function that answers them per request. `undefined` values are omitted.
   */
  headers?: RequestHeaders;
  /** The processor to call, from `defineProvider`. Default: `LANE_PROCESSOR`. */
  provider?: Provider;
  /**
   * The payment methods that the merchant accepts: `LANE_WALLET`, `HOSTED_CARD_CHECKOUT` and other wallet entries of
   * `defineProvider` that the processor registers. Lane signs them into every cart, and the processor refuses an
   * approval from any other wallet. A paid tool or a freeze can narrow the list, never widen it. Default:
   * `[LANE_WALLET, HOSTED_CARD_CHECKOUT]`, without `HOSTED_CARD_CHECKOUT` when the processor hosts no wallet.
   */
  supportedPaymentMethods?: readonly PaymentMethod[];
  /** The Lane merchant id, `mch_...`. With Lane's signer, it names the key set that Lane publishes for the merchant. */
  merchantId?: string;
  /**
   * The public URL where the merchant serves `exportPublicJwks(signingKeys)`. Set it only with `signingKeys`. Default:
   * `MERCHANT_SIGNING_JWKS_PATH` on the origin of the resource.
   */
  signingJwksUri?: URL;
  /**
   * The canonical public MCP resource URL, sent as `x-lane-resource` on every processor RPC. The SDK never derives it
   * from a request header. Use the exact local URL for credentials created by setup. For legacy sandbox keys
   * without `resource` or `resources`, the SDK uses the provider's sandbox resource.
   */
  resource?: URL;
  /** Every canonical public MCP resource URL that this server hosts. `resource` comes first when both are set. */
  resources?: readonly URL[];
  /**
   * The merchant's signing key pairs, used in the merchant process. Index 0 signs, and every pair stays published, so
   * a rotation needs no downtime. Do not combine with `signer`.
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
   * Answers the id of one tool call, which keys the charges of a metered or variable paid tool, so a retry bills once.
   * Default: the `sessionId` and JSON-RPC request id (`requestId` or `mcpReq.id`) of the MCP request handler context.
   * Without a session id, as on a stateless transport, the call throws `TypeError` (`invalid_request`) before freezing
   * or billing unless this answers a non-empty id that the client repeats on a retry.
   */
  resolveCallId?: (ctx: Ctx) => string | undefined;
  /**
   * The budget of the one cart per caller that every variable-price `lane.paidTool` shares. The buyer approves it once,
   * and each call draws on it. Default: `{maximumTotalCents: 1000}`.
   */
  variableBudget?: VariableBudget;
  /** A `fetch` to use in place of the global one for every request to the processor. */
  fetchImpl?: typeof fetch;
  /** The signing secrets of the merchant's webhook endpoints and their handlers, for `lane.webhooks`. */
  webhooks?: WebhooksConfig;
};

/** The sandbox overload adds a guest helper while keeping the original one-argument ResolveCaller contract. */
type SandboxConfig<Ctx> = Omit<LanePaymentsConfig<Ctx>, 'resolveCaller'> & {
  resolveCaller: (ctx: Ctx, lane: Pick<LanePayments<Ctx>, 'guestCaller'>) =>
    CallerIdentity | GuestCaller | null | undefined | Promise<CallerIdentity | GuestCaller | null | undefined>;
};

/** The members of a `LanePayments` that act for the merchant and take no caller. */
type LaneMembers = {
  readonly merchant: MerchantConfig;
  readonly lineItems: LaneLineItems;
  readonly identities: LaneIdentities;
  readonly disputes: {
    submitEvidence(disputeId: string, input: SubmitDisputeEvidenceInput): Promise<SubmitDisputeEvidenceResult>;
    accept(disputeId: string, reason?: string): Promise<SubmitDisputeEvidenceResult>;
  };
  readonly webhooks: LaneWebhooks;
};

/** How a `LanePayments` resolves the caller and the call id, and the budget of its shared cart. */
type LaneOptions<Ctx> = {
  resolveCaller?: SandboxConfig<Ctx>['resolveCaller'];
  guest?: () => GuestCaller;
  resolveCallId?: (ctx: Ctx) => string | undefined;
  variableBudget?: VariableBudget;
};

let open: <Ctx>(members: LaneMembers, client: LaneClient, options: LaneOptions<Ctx>) => LanePayments<Ctx>;

const contractHashOf = (
  client: LaneClient,
  definition: {name: string; description?: string; inputSchema?: Record<string, unknown>; annotations?: Record<string, unknown>},
): (() => Promise<string>) => {
  const {name, description, inputSchema, annotations} = definition;
  const canonical = listedToolContractText(client.merchant.resource, {
    name,
    ...(description !== undefined ? {description} : {}),
    ...(inputSchema ? {inputSchema} : {}),
    ...(annotations ? {annotations} : {}),
  });
  let cached: Promise<string> | undefined;
  return () => {
    if (!cached) {
      const pending = sha256Hex(canonical)
        .then((hex) => `sha256:${hex}`)
        .catch((err: unknown) => {
          if (cached === pending) cached = undefined;
          throw err;
        });
      cached = pending;
    }
    return cached;
  };
};

const WithMembers = class {} as new () => LaneMembers;

/**
 * The root object that `createLanePayments` answers. `as`, `fromContext` and `asMerchant` answer a client that acts for
 * a caller or the merchant. The service clients stay in a private field, which a `{...lane}` copy does not have.
 */
export class LanePayments<Ctx = unknown> extends WithMembers {
  #client!: LaneClient;
  #resolveCaller?: (ctx: Ctx) => ReturnType<SandboxConfig<Ctx>['resolveCaller']>;
  #makeGuest?: () => GuestCaller;
  #guest?: GuestCaller;
  #callIdOf!: (ctx: Ctx) => string | undefined;
  #cart!: SharedCart;

  private constructor() {
    super();
  }

  static {
    open = <C>(members: LaneMembers, client: LaneClient, options: LaneOptions<C>) => {
      const lane = Object.assign(new LanePayments<C>(), members);
      lane.#client = client;
      const {resolveCaller} = options;
      if (resolveCaller && resolveCaller.length >= 2) {
        const helpers = Object.freeze({guestCaller: () => lane.guestCaller()});
        lane.#resolveCaller = (ctx) => resolveCaller(ctx, helpers);
      } else {
        // Existing resolvers receive exactly the original request context.
        lane.#resolveCaller = resolveCaller as ResolveCaller<C> | undefined;
      }
      lane.#makeGuest = options.guest;
      lane.#callIdOf = options.resolveCallId ?? mcpCallId;
      lane.#cart = new SharedCart(options.variableBudget);
      return lane;
    };
  }

  /**
   * Opt in to a guest scope for a fixed-price sandbox payment. Returns null outside the Lane sandbox.
   * The agent echoes result._meta['lane/guestRef'] in request _meta on retry. Lane approval is still required.
   */
  guestCaller(): GuestCaller | null {
    if (!this.#makeGuest) return null;
    return this.#guest ??= this.#makeGuest();
  }

  /** Answers the client of `caller`. With no valid caller, its operations are refused with `caller_unauthenticated`. */
  as(caller: CallerIdentity | null | undefined): CallerClient {
    return bindActor(new CallerClient(), this.#client, () => caller);
  }

  /**
   * Answers the client of the caller that the merchant's `resolveCaller` answers for `ctx`. It calls `resolveCaller`
   * on the first operation, once, and keeps the answer.
   */
  fromContext(ctx: Ctx): CallerClient {
    const resolveCaller = this.#resolveCaller;
    return bindActor(new CallerClient(), this.#client, async () => {
      const caller = await resolveCaller?.(ctx);
      return caller instanceof GuestCaller ? null : caller;
    });
  }

  /** Answers the client that acts as the merchant, with no owner check, for trusted merchant background work. */
  asMerchant(): MerchantClient {
    return bindActor(new MerchantClient(), this.#client, 'merchant');
  }

  /**
   * The AP2 capability that a merchant may declare under `capabilities.experimental["lane/ap2"]`. A merchant needs
   * none, because the first paid-tool response carries the payment instructions.
   */
  capability(): Ap2Capability {
    return capabilityOf(this.#client);
  }

  /**
   * Wraps a paid tool and answers the handler `(args, extra) => Promise<McpToolResult>` for any MCP server library. It
   * binds the contract hash of the tool, and wraps a plain string or JSON return into an `McpToolResult`.
   *
   * With a fixed price, integer cents or `price.fixed`, each call freezes a quote whose id derives from the tool name
   * and the arguments. The handler runs only after the buyer approved. Then the wrapper bills the fixed line and closes
   * with delivery proof, or cancels the checkout when the handler fails.
   *
   * With `price.metered` or `price.variable`, every such tool of this `LanePayments` adds its line, and one more for a
   * `callFee`, to one cart per caller under `variableBudget`. The buyer approves the cart once. Each call bills its
   * units, or what the handler reports with `call.charge`, with the proof hash of its output or the one that
   * `call.evidence` sets. The checkout closes when the budget cannot pay for the least call, or on
   * `lane.release(caller)`, and the close attests the proof hashes of its charges. Register every such tool before the
   * first call.
   *
   * For recurring subscriptions, budget-only checkouts or custom quotes, use `lane.tool` or a `Quote` handle.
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
      return this.#guardTry(variablePaidTool(clientOf, this.#callIdOf, this.#cart, tool, handler as VariablePaidToolHandler<Args>), false);
    }
    const resolveCaller = this.#resolveCaller;
    return this.#guardTry(paidTool(
      async (extra: Ctx) => {
        const caller = await resolveCaller?.(extra);
        return caller instanceof GuestCaller && caller !== this.#guest ? null : caller;
      },
      (caller) => this.as(caller),
      definition as PaidToolDefinition<Args>,
      handler as PaidToolHandler<Args>,
      contractHash,
    ), !!this.#makeGuest);
  }

  #guardTry<Args>(run: (args: Args, extra: Ctx) => Promise<McpToolResult>, enabled: boolean) {
    return async (args: Args, extra: Ctx) => {
      if (!enabled && requestMeta(extra)[SANDBOX_TRY] !== undefined) {
        return refusalResult('environment_mismatch', 'try requires a fixed-price paid tool with sandbox credentials');
      }
      return run(args, extra);
    };
  }

  /**
   * Closes the shared checkout of the variable paid tools of `caller`, or cancels it while it awaits approval. The next
   * call of such a tool freezes a new cart, which needs a new approval. Answers `checkout_not_approved` when the caller
   * has no open shared checkout.
   */
  async release(caller: CallerIdentity): Promise<CloseCheckoutResult | CancelCheckoutResult> {
    return releaseShared(this.as(caller), this.#cart);
  }

  /**
   * Wraps a tool whose handler controls its own quote through `ctx`, a `ToolCall`. The handler runs at once and names
   * its quote with `ctx.quote(id)`. A `freeze` that names this tool binds its contract hash. The wrapper turns a plain
   * string or JSON return into an `McpToolResult`, and a thrown `PaymentNotAdmitted` into its `result`.
   */
  tool<Args>(definition: ToolDefinition, handler: ToolHandler<Args>): (args: Args, extra: Ctx) => Promise<McpToolResult> {
    const contractHash = contractHashOf(this.#client, definition);
    return this.#guardTry(tool((extra: Ctx) => this.fromContext(extra), definition, handler, contractHash), false);
  }

  /**
   * Signs the merchant's own mandate, such as an `AP2Mandate` subclass with `defineMandateExtension` extensions, with
   * the configured signer. It checks the extensions first, sets `mandate.jws` and answers the record without storing
   * it. Lane's signer signs only the four mandates of Lane's operations, and refuses any other kind with `TypeError`
   * before it sends a request.
   */
  async signMandate(mandate: AP2Mandate): Promise<PersistedMandateRecord> {
    mandate.validateExtensions();
    mandate.jws = await this.#client.signer.sign(mandate);
    return mandate.toRecord();
  }
}

function lanePayments<Ctx>(members: LaneMembers, client: LaneClient, options: LaneOptions<Ctx> = {}): LanePayments<Ctx> {
  return open(members, client, options);
}

/** The merchant's answers to a dispute. Lane hashes the evidence. */
function disputesThrough(rpc: ProcessorClients): LaneMembers['disputes'] {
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
 * Builds the `LanePayments` client of the processor `provider`, `LANE_PROCESSOR` by default. Every mode calls the
 * processor's `mcp_payments.processor.v1` services.
 *
 * Without `signingKeys` or `signer`, the processor signs mandates, in mode `managed`. With either, in mode
 * `self_managed`, the processor answers unsigned mandates, the client signs them in the merchant process and sends them
 * back. Private keys never leave that process.
 *
 * Throws a `TypeError` that names the field for:
 *
 * - malformed or half-specified `clientId` and `clientSecret`, or malformed `headers`
 * - `signingKeys` together with `signer`, or `signingKeys` without `resource`, `resources` or `signingJwksUri`
 * - `signingJwksUri` without `signingKeys`
 * - a `signer` with no `sign` function, a blank `kid`, or a `signingJwksUri` that is not https or http on localhost
 * - a `provider` that is not a processor
 * - a `supportedPaymentMethods` list that is empty, repeats an entry, or holds one that is neither a wallet nor
 *   `HOSTED_CARD_CHECKOUT`, or `HOSTED_CARD_CHECKOUT` for a processor that hosts no wallet
 * - a malformed `name` or `maximumTotalCents` of `variableBudget`
 *
 * Throws a `RangeError` for a `signer` whose `alg` is not `ES256`, `EdDSA` or `RS256`. It ignores every field outside
 * `LanePaymentsConfig`.
 */
export function createLanePayments<Ctx = unknown>(config: SandboxConfig<Ctx>): LanePayments<Ctx>;
export function createLanePayments<Ctx = unknown>(config?: LanePaymentsConfig<Ctx>): LanePayments<Ctx>;
export function createLanePayments<Ctx = unknown>(config: LanePaymentsConfig<Ctx> | SandboxConfig<Ctx> = {}): LanePayments<Ctx> {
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
  const {clientId: id, clientSecret: secret} = credentials;
  const sandbox = provider === LANE_PROCESSOR && typeof headers !== 'function'
    && !Object.keys(headers ?? {}).some(name => name.trim().toLowerCase() === 'authorization')
    && sandboxCredentials(id, secret);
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
      ...(sandbox && id && secret ? {guest: () => new GuestCaller(secret, id, merchantConfig.resource.href)} : {}),
      ...(resolveCaller ? {resolveCaller} : {}),
      ...(resolveCallId ? {resolveCallId} : {}),
      ...(variableBudget ? {variableBudget} : {}),
    },
  );
}
