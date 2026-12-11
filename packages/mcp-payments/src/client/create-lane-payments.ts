/**
 * @file `LanePayments` and `createLanePayments`: the root object and factory that builds the thin Connect client from
 * the merchant config. Contains no server engine or store logic.
 */

import {HttpProducts, type LaneProducts} from '../catalog/products.js';
import {disputeContestToProto, disputeReceiptFromProto, type SubmitDisputeEvidenceInput, type SubmitDisputeEvidenceResult} from '../checkout/delivery.js';
import {HttpIdentities, type CallerIdentity, type LaneIdentities, type ResolveCaller} from '../checkout/identities.js';
import {savedCardFromProto, type SavedCard} from '../checkout/payment-methods.js';
import {MERCHANT_SIGNING_JWKS_PATH} from '../definitions.js';
import type {McpToolResult} from '../lib/common.js';
import type {AP2Mandate, PersistedMandateRecord} from '../mandates/mandate.js';
import {hookSigner, keySigner, managedSigner} from '../signer/signers.js';
import {channelFor, processorClients, type ProcessorClients} from '../transport/connect.js';
import {laneIntegrationHeaders} from '../transport/lane.js';
import {checkProvider, LANE_PROCESSOR, LANE_WALLET, type Provider} from '../transport/providers.js';
import {answered, bindActor, ToolContracts, type LaneClient} from './base.js';
import {CallerClient, MerchantClient} from './clients.js';
import {capabilityOf, registerTools, type Ap2Capability} from './discovery.js';
import {merchantConfigFrom, type LanePaymentsConfig, type MerchantConfig, type ResolveCart} from './merchant.js';
import {paidTool, type PaidToolDefinition, type PaidToolHandler} from './paid-tool.js';
import {tool, type ToolDefinition, type ToolHandler} from './tool.js';
import {webhooksThrough, type LaneWebhooks} from './webhooks.js';

/**
 * The members of a `LanePayments` that act for the merchant and take no caller: the merchant, the catalog, the
 * identities, the cards on file, the disputes and the webhook entry point.
 */
export type LaneMembers = {
  readonly merchant: MerchantConfig;
  readonly products: LaneProducts;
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
  resolveCart: ResolveCart<Ctx> | undefined,
) => LanePayments<Ctx>;

const WithMembers = class {} as new () => LaneMembers;

/**
 * The root object that `createLanePayments` answers. It holds the merchant-level members, and binds a client to an
 * actor: `as` to a caller, `fromContext` to the caller that `resolveCaller` answers for a request context, and
 * `asMerchant` to the merchant. The service clients stay in a private field, so a `{...lane}` copy runs nothing.
 */
export class LanePayments<Ctx = unknown> extends WithMembers {
  #client!: LaneClient;
  #resolveCaller?: ResolveCaller<Ctx>;
  #resolveCart?: ResolveCart<Ctx>;

  private constructor() {
    super();
  }

  static {
    open = <C>(
      members: LaneMembers,
      client: LaneClient,
      resolveCaller: ResolveCaller<C> | undefined,
      resolveCart: ResolveCart<C> | undefined,
    ) => {
      const lane = Object.assign(new LanePayments<C>(), members);
      lane.#client = client;
      lane.#resolveCaller = resolveCaller;
      lane.#resolveCart = resolveCart;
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
   * Wraps the handler of a paid tool, and answers the handler `(args, extra) => Promise<McpToolResult>` to pass to any
   * MCP server library. It registers the contract hash of the tool as `registerTools` does. Each call resolves the
   * caller with `fromContext(extra)` and checks the approval before `handler` runs: without one it answers the
   * handoff, for a refusal the refusal, and `handler` does not run. `handler` receives the authorized checkout and a
   * `charge` that answers only a recorded charge and throws `PaymentNotAdmitted` otherwise, which the wrapper answers.
   * Without `definition.cart` one call is one purchase: the wrapper bills fixed lines after `handler`, closes the
   * checkout with the output as its receipt, cancels it when `handler` throws, and a later call with the same arguments
   * is a new purchase that needs a new approval. With `definition.cart`, many calls bill one session cart, and the
   * wrapper never closes it.
   */
  paidTool<Args>(definition: PaidToolDefinition<Args, Ctx>, handler: PaidToolHandler<Args>): (args: Args, extra: Ctx) => Promise<McpToolResult> {
    const {name, description, inputSchema, annotations} = definition;
    registerTools(this.#client, [
      {name, ...(description !== undefined ? {description} : {}), ...(inputSchema ? {inputSchema} : {}), ...(annotations ? {annotations} : {})},
    ]);
    return paidTool((extra: Ctx) => this.fromContext(extra), definition, handler, this.#resolveCart);
  }

  /**
   * Wraps a non-payment MCP tool and registers its contract hash. Unlike `paidTool`, it never calls `openCheckout` or
   * freezes a cart: the handler can stage products onto a shared `SessionCart` via `ctx.emitProduct`, inspect cart
   * status via `ctx.cartStatus`, emit billing events against an already-authorized checkout via `ctx.charge` /
   * `ctx.emitCharges`, update pricing, or close/cancel a checkout.
   */
  tool<Args>(definition: ToolDefinition<Args, Ctx>, handler: ToolHandler<Args>): (args: Args, extra: Ctx) => Promise<McpToolResult> {
    const {name, description, inputSchema, annotations} = definition;
    registerTools(this.#client, [
      {name, ...(description !== undefined ? {description} : {}), ...(inputSchema ? {inputSchema} : {}), ...(annotations ? {annotations} : {})},
    ]);
    return tool((extra: Ctx) => this.fromContext(extra), definition, handler, this.#resolveCart);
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
  resolveCart?: ResolveCart<Ctx>,
): LanePayments<Ctx> {
  return open(members, client, resolveCaller, resolveCart);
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
 * `auth` supplies the credentials matching `provider.authScheme` (required unless the provider uses `none` or `mtls`).
 *
 * A merchant `signer` is a plain signing hook (`SignerConfig`); the SDK refuses one with no `sign` function, a blank
 * `kid`, an `alg` outside `ES256`, `EdDSA` and `RS256`, or a `signingJwksUri` that is not https. Also refused:
 * missing or mismatched `auth` for `provider.authScheme`, `signingKeys` together with `signer`, `signingJwksUri`
 * without `signingKeys`, a `provider` that `channelFor` refuses (one that is not a processor too), and a `wallets`
 * entry that is not a wallet, that `checkProvider` refuses or that repeats the approval tool of another, with a
 * `TypeError` that names its field. The function reads only the fields of `LanePaymentsConfig`, and ignores every
 * other field.
 */
export function createLanePayments<Ctx = unknown>(config: LanePaymentsConfig<Ctx>): LanePayments<Ctx> {
  if (!config || typeof config !== 'object') {
    throw new TypeError('createLanePayments requires a configuration object');
  }
  const {auth, merchant, merchantId, lane, signingJwksUri, resource, signingKeys, signer, resolveCaller, resolveCart, fetchImpl, paymentMethods, savePaymentMethod, webhooks} =
    config;
  const provider = config.provider ?? LANE_PROCESSOR;
  const merchantConfig = merchantConfigFrom({merchant, merchantId, signingJwksUri, resource});
  const extraHeaders = laneIntegrationHeaders(provider, merchantConfig.resource, lane);
  const transport = channelFor(provider, {auth, fetchImpl}, extraHeaders);
  const wallets = walletsOf(config.wallets ?? [LANE_WALLET]);
  if (merchantConfig.signingJwksUri && !signingKeys) {
    throw new TypeError('createLanePayments takes `signingJwksUri` only with `signingKeys`: it names where the merchant serves those keys');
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
      products: new HttpProducts(transport),
      identities: new HttpIdentities(transport),
      paymentMethods: paymentMethodsThrough(rpc),
      disputes: disputesThrough(rpc),
      webhooks: webhooksThrough(rpc, webhooks),
    },
    {
      merchant: merchantConfig,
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
    resolveCart,
  );
}
