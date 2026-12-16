/**
 * @file The checks of the processor suite that run through the merchant primitives: each one builds a real merchant
 * with `createLanePayments` on the processor under test, drives it with `lane.paidTool`, `lane.tool`, `quote(id)`,
 * `lane.lineItems`, `lane.identities` and `lane.disputes`, and plays the wallet at the `checkout_url` of each handoff.
 */

import {computeProofHash} from '../checkout/delivery.js';
import type {CallerIdentity} from '../checkout/identities.js';
import {createLanePayments, type LanePayments} from '../client/create-lane-payments.js';
import {PaymentNotAdmitted, type Quote} from '../client/quote.js';
import type {McpToolResult} from '../lib/common.js';
import {decodeJwtPayload, generateLaneKeyPair} from '../lib/crypto.js';
import type {ProofEvidence} from '../checkout/delivery.js';
import {price} from '../line-items/prices.js';
import {HOSTED_CARD_CHECKOUT, type PaymentMethod} from '../transport/providers.js';
import {verifyWebhook} from '../webhooks/verify-webhook.js';
import {CheckFailed, CheckUnsupported, caseOf, codeOf, expectThat, payloadOf, type ConformanceContext} from './harness.js';
import {WalletActor, answersNotFound, forgedUrl} from './wallet-actor.js';
import type {ReceivedWebhook} from './webhook-receiver.js';

/** The request context of a tool call of a conformance merchant: its caller and the id of the call. */
type Extra = {caller: CallerIdentity; callId: string};

/** A merchant of one check: its `LanePayments`, its caller, the client of that caller and a new context per call. */
type Merchant = {
  lane: LanePayments<Extra>;
  caller: CallerIdentity;
  client: ReturnType<LanePayments<Extra>['as']>;
  extra(): Extra;
};

/**
 * Builds a merchant on the processor under test for one check, with a caller of its own. It supports the payment
 * methods `o.methods`, else the wallet of the suite, else the default methods.
 */
export function merchantOf(ctx: ConformanceContext, label: string, o: {variableBudgetCents?: number; methods?: readonly PaymentMethod[]} = {}): Merchant {
  const {clientId, clientSecret, headers, fetchImpl, signingKeys} = ctx.options;
  const caller = {sub: `conformance-${ctx.run}-${label}`, clientResource: 'https://conformance.example/agent'};
  let calls = 0;
  const lane = createLanePayments<Extra>({
    provider: ctx.provider,
    ...(o.methods ? {supportedPaymentMethods: o.methods} : ctx.options.wallet ? {supportedPaymentMethods: [ctx.options.wallet]} : {}),
    resource: ctx.resource,
    ...(clientId !== undefined ? {clientId} : {}),
    ...(clientSecret !== undefined ? {clientSecret} : {}),
    ...(headers !== undefined ? {headers} : {}),
    ...(fetchImpl !== undefined ? {fetchImpl} : {}),
    ...(signingKeys !== undefined ? {signingKeys} : {}),
    ...(o.variableBudgetCents !== undefined ? {variableBudget: {maximumTotalCents: o.variableBudgetCents}} : {}),
    resolveCaller: (x) => x.caller,
    resolveCallId: (x) => x.callId,
  });
  return {lane, caller, client: lane.as(caller), extra: () => ({caller, callId: `${label}-${++calls}`})};
}

function walletOf(ctx: ConformanceContext): WalletActor {
  if (!ctx.options.walletKey || !ctx.options.wallet) throw new CheckUnsupported('no wallet and walletKey: the suite cannot play the wallet');
  const issuer = ctx.options.wallet.keys!.issuer;
  return new WalletActor(
    {key: ctx.options.walletKey, issuer},
    {...(ctx.options.fetchImpl ? {fetchImpl: ctx.options.fetchImpl} : {}), ...(ctx.options.instrument ? {instrument: ctx.options.instrument} : {})},
  );
}

const textOf = (r: McpToolResult): string => r.content.map((c) => c.text).join('');

function handoffOf(r: McpToolResult, what: string): {checkoutId: string; checkoutUrl: string} {
  const body = payloadOf(r);
  expectThat(body.status === 'payment_required', `${what} answered ${JSON.stringify(body.status ?? body.error)}, expected payment_required`);
  expectThat(typeof body.checkout_url === 'string' && body.checkout_url !== '', `${what} answered a handoff with no checkout_url`);
  return {checkoutId: body.checkout_id as string, checkoutUrl: body.checkout_url as string};
}

async function checkoutHandoff(quote: Quote): Promise<{checkoutId: string; checkoutUrl: string}> {
  try {
    await quote.checkout();
  } catch (err) {
    if (err instanceof PaymentNotAdmitted) return handoffOf(err.result, 'quote.checkout');
    throw err;
  }
  throw new CheckFailed('quote.checkout answered a paid checkout before the buyer approved');
}

const evidenceOf = (r: McpToolResult): ProofEvidence => ({content: r.content, structuredContent: r.structuredContent ?? null}) as unknown as ProofEvidence;

async function optional<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (codeOf(err) === 'unimplemented') throw new CheckUnsupported(`${what} answered unimplemented`);
    throw err;
  }
}

async function fixedHandoff(ctx: ConformanceContext, label: string, methods?: readonly PaymentMethod[]) {
  const m = merchantOf(ctx, label, methods ? {methods} : {});
  let ran = 0;
  const tool = m.lane.paidTool({name: 'conformance_report', description: 'Writes a report on a topic.', price: 125}, async (args: {topic: string}) => {
    ran++;
    return `report on ${args.topic}`;
  });
  const call = () => tool({topic: 'lane'}, m.extra());
  const answer = await call();
  const h = handoffOf(answer, 'the fixed paid tool');
  expectThat(ran === 0, 'the paid tool ran its handler before the buyer approved');
  return {m, call, ...h, offered: payloadOf(answer).wallets as readonly {tool?: string; approval_url?: string}[], ran: () => ran};
}

/** `line_items.round_trip`. */
export async function lineItemsRoundTrip(ctx: ConformanceContext): Promise<void> {
  const {lane} = merchantOf(ctx, 'line_items');
  const id = `conf_item_${ctx.run}`;
  const created = await lane.lineItems.create({id, title: 'Conformance item'});
  expectThat(created.id === id, 'lineItems.create answered another id');
  expectThat((await lane.lineItems.get(id))?.title === 'Conformance item', 'lineItems.get did not read the created line item');
  const updated = await lane.lineItems.update(id, {title: 'Conformance item v2'});
  expectThat(updated.title === 'Conformance item v2', 'lineItems.update did not change the title');
  expectThat((await lane.lineItems.list({limit: 1000})).some((i) => i.id === id), 'lineItems.list did not list the line item');
  const synced = await lane.lineItems.sync([{id: `${id}_sync`, title: 'Conformance synced item'}]);
  expectThat(synced.created === 1, `lineItems.sync created ${synced.created} line items, expected 1`);
  await lane.lineItems.archive(id);
  expectThat((await lane.lineItems.get(id)) === null, 'lineItems.get read an archived line item');
}

/** `quote.round_trip`. */
export async function quoteRoundTrip(ctx: ConformanceContext): Promise<void> {
  const {client} = merchantOf(ctx, 'quote');
  const quote = client.quote(`conf-quote-${ctx.run}`);
  await quote.add({id: 'conformance-a', title: 'Conformance A', price: price.fixed(200)});
  const merged = await quote.add({id: 'conformance-a', title: 'Conformance A', price: price.fixed(200)});
  expectThat(merged.lineItems.length === 1, `a repeat add answered ${merged.lineItems.length} lines, expected one merged line`);
  expectThat(merged.expectedTotalCents === 400, `the merged quote expects ${merged.expectedTotalCents} cents, expected 400`);
  const conflict = await quote.add({id: 'conformance-a', title: 'Conformance A', price: price.variable('metered', {maxCentsPerCharge: 100, expectedCents: 100})}).then(
    () => 'answered',
    (err: unknown) => codeOf(err) ?? String(err),
  );
  expectThat(conflict === 'quote_line_items_conflict', `an add at another price answered ${conflict}, expected quote_line_items_conflict`);
  await quote.add({id: 'conformance-b', title: 'Conformance B', price: price.fixed(300)});
  const removed = await quote.remove({lineItemId: 'conformance-a'});
  expectThat(removed.lineItems.map((l) => l.id).join() === 'conformance-b', 'remove did not remove the line');
  expectThat((await quote.items()).expectedTotalCents === 300, 'items did not read the quote after remove');
  expectThat((await quote.clear()).lineItems.length === 0, 'clear left lines in the quote');
}

/** `identity.round_trip`. */
export async function identityRoundTrip(ctx: ConformanceContext): Promise<void> {
  const {lane} = merchantOf(ctx, 'identity');
  expectThat(Array.isArray(await lane.identities.list({limit: 10})), 'identities.list did not answer a list');
  expectThat((await lane.identities.get(`buyer_conformance_unknown_${ctx.run}`)) === null, 'identities.get did not answer null for an unknown buyer');
}

/** `paid_tool.fixed`. */
export async function paidToolFixed(ctx: ConformanceContext): Promise<void> {
  const wallet = walletOf(ctx);
  const f = await fixedHandoff(ctx, 'fixed');
  const shown = await wallet.picture(f.checkoutUrl);
  expectThat(shown.checkoutId === f.checkoutId, 'GetCheckout named another checkout than the handoff');
  expectThat(Number(shown.maximumTotalCents) === 125, `GetCheckout shows a maximum of ${shown.maximumTotalCents} cents, expected 125`);
  expectThat(shown.processor === ctx.processorIssuer, `GetCheckout names the processor ${shown.processor}, expected ${ctx.processorIssuer}`);
  await wallet.approve(f.checkoutUrl);
  const out = await f.call();
  expectThat(!out.isError && textOf(out) === 'report on lane', `the approved call answered ${textOf(out)}`);
  expectThat(f.ran() === 1, 'the approved call did not run the handler once');
  const checkout = await f.m.client.getCheckout(f.checkoutId);
  expectThat(checkout?.state === 'closed', `the checkout is ${checkout?.state ?? 'missing'}, expected closed`);
  const proofHash = computeProofHash(evidenceOf(out));
  const order = decodeJwtPayload(checkout!.order!.confirmationJws);
  expectThat(order.proof_hash === proofHash, 'the order confirmation does not commit to the proof hash of the output');
  const charged = (await f.m.lane.asMerchant().mandateGraph(f.checkoutId)).chargeReceipts.reduce((sum, r) => sum + r.amount_cents, 0);
  expectThat(charged === 125, `the checkout charged ${charged} cents, expected 125`);
  const attested = await f.m.client.updateReceipt({checkoutId: f.checkoutId, proofHash});
  expectThat(attested.payload.proof_hash === proofHash && attested.payload.checkout_id === f.checkoutId, 'updateReceipt did not attest the delivery of the checkout');
}

/** `quote.multi_tool`. */
export async function quoteMultiTool(ctx: ConformanceContext): Promise<void> {
  const wallet = walletOf(ctx);
  const m = merchantOf(ctx, 'multi');
  const basket = `basket-${ctx.run}`;
  const add = m.lane.tool({name: 'conformance_basket_add', description: 'Adds an item to the basket.'}, async (args: {id: string; cents: number}, call) => {
    await call.quote(basket).add({id: args.id, title: args.id, price: price.fixed(args.cents)});
    return 'added';
  });
  const buy = m.lane.tool({name: 'conformance_basket_buy', description: 'Buys the basket.'}, async (_args: Record<string, never>, call) => {
    const quote = call.quote(basket);
    await quote.freeze();
    const paid = await quote.checkout();
    for (const line of paid.snapshot.cart.line_items) await paid.emitCharge({lineItemId: line.id, idempotencyKey: `${paid.checkoutId}:${line.id}`});
    const closed = await paid.close({proofHash: computeProofHash('basket delivered')});
    if (!closed.ok) throw new CheckFailed(`close answered ${closed.errorCode}: ${closed.message}`);
    return {checkout_id: paid.checkoutId, final_total_cents: closed.finalTotalCents ?? null};
  });
  await add({id: 'conformance-a', cents: 200}, m.extra());
  await add({id: 'conformance-b', cents: 300}, m.extra());
  const h = handoffOf(await buy({}, m.extra()), 'the basket checkout');
  const shown = await wallet.picture(h.checkoutUrl);
  expectThat(shown.lineItems.length === 0 || shown.lineItems.map((l) => l.id).join() === 'conformance-a,conformance-b', 'GetCheckout shows other lines than the quote');
  expectThat(Number(shown.maximumTotalCents) === 500, `GetCheckout shows a maximum of ${shown.maximumTotalCents} cents, expected 500`);
  await wallet.approve(h.checkoutUrl);
  const done = await buy({}, m.extra());
  const body = payloadOf(done);
  expectThat(!done.isError && body.checkout_id === h.checkoutId, `the approved basket answered ${textOf(done)}`);
  const charged = (await m.lane.asMerchant().mandateGraph(h.checkoutId)).chargeReceipts.reduce((sum, r) => sum + r.amount_cents, 0);
  expectThat(charged === 500, `the basket charged ${charged} cents, expected 500`);
  const reversed = await m.client.reverse({checkoutId: h.checkoutId, amountCents: 100, reason: 'conformance partial refund'});
  expectThat(reversed.ok, `reverse answered ${reversed.ok ? '' : `${reversed.errorCode}: ${reversed.message}`}`);
  expectThat(reversed.ok && reversed.reversedAmountCents === 100, 'reverse did not reverse 100 cents');

  const other = m.client.quote(`basket-cancel-${ctx.run}`);
  await other.add({id: 'conformance-c', title: 'Conformance C', price: price.fixed(150)});
  await other.freeze();
  const pending = await checkoutHandoff(other);
  const cancelled = await other.cancel({reason: 'conformance'});
  expectThat(cancelled.ok && cancelled.checkout.state === 'cancelled', 'cancel did not cancel the checkout that awaits approval');
  expectThat(await answersNotFound(() => wallet.client(pending.checkoutUrl).getCheckout({})), 'the checkout_url of a cancelled checkout did not answer NotFound');
}

async function variableToTopUp(ctx: ConformanceContext, label: string) {
  const wallet = walletOf(ctx);
  const m = merchantOf(ctx, label, {variableBudgetCents: 10});
  const search = m.lane.paidTool(
    {name: 'conformance_search', description: 'Searches the index.', price: price.metered('$0.03 per query', {unit: 'query', unitPriceCents: 3}), unitsPerCall: 1},
    async (args: {q: string}) => `results for ${args.q}`,
  );
  const summarize = m.lane.paidTool(
    {name: 'conformance_summarize', description: 'Summarizes a page.', price: price.variable('Up to $0.04 per summary', {maxCentsPerCharge: 4})},
    async (_args: {url: string}, call) => {
      call.charge({cents: 4});
      return 'a summary';
    },
  );
  const h = handoffOf(await search({q: 'first'}, m.extra()), 'the variable paid tool');
  expectThat(handoffOf(await summarize({url: 'https://a.example'}, m.extra()), 'the second variable paid tool').checkoutId === h.checkoutId, 'two variable paid tools of one caller answered two checkouts');
  await wallet.approve(h.checkoutUrl);
  expectThat(textOf(await search({q: 'one'}, m.extra())) === 'results for one', 'the approved search did not run');
  expectThat(textOf(await summarize({url: 'https://b.example'}, m.extra())) === 'a summary', 'the approved summary did not run');
  const topUp = payloadOf(await summarize({url: 'https://c.example'}, m.extra()));
  expectThat(topUp.status === 'reauthorization_required', `a call over the budget answered ${JSON.stringify(topUp.status ?? topUp.error)}, expected reauthorization_required`);
  expectThat(topUp.checkout_id === h.checkoutId, 'the top-up names another checkout');
  const checkoutUrl = topUp.checkout_url as string;
  const shown = await wallet.picture(checkoutUrl);
  expectThat(shown.checkoutId === h.checkoutId && shown.topUp !== undefined, 'GetCheckout shows no pending top-up');
  return {wallet, m, search, summarize, checkoutId: h.checkoutId, checkoutUrl, shown};
}

/** `paid_tool.variable_shared_cart`. */
export async function paidToolVariableSharedCart(ctx: ConformanceContext): Promise<void> {
  const v = await variableToTopUp(ctx, 'variable');
  const approved = await v.wallet.approve(v.checkoutUrl);
  expectThat(approved.checkoutId === v.checkoutId, 'the top-up approved another checkout');
  expectThat(Number(approved.budgetCents) >= Number(v.shown.topUp!.requestedBudgetCents), 'the top-up approved less than the requested budget');
  expectThat(textOf(await v.summarize({url: 'https://c.example'}, v.m.extra())) === 'a summary', 'the call after the top-up did not run');
  const released = await v.m.lane.release(v.m.caller);
  expectThat(released.ok, `release answered ${released.ok ? '' : `${released.errorCode}: ${released.message}`}`);
  const charges = (await v.m.lane.asMerchant().mandateGraph(v.checkoutId)).chargeReceipts.map((r) => r.amount_cents);
  expectThat(charges.join() === '3,4,4', `the shared checkout charged [${charges.join(', ')}] cents, expected [3, 4, 4]`);
  expectThat((await v.m.client.getCheckout(v.checkoutId))?.state === 'closed', 'release did not close the shared checkout');
}

/** `wallet_service.decline`. */
export async function walletDecline(ctx: ConformanceContext): Promise<void> {
  const wallet = walletOf(ctx);
  const f = await fixedHandoff(ctx, 'decline');
  const res = await wallet.decline(f.checkoutUrl, await wallet.picture(f.checkoutUrl), 'conformance');
  if (res.outcome.case !== 'declined') throw new CheckFailed(`Decline answered ${caseOf(res)}, expected declined`);
  expectThat(res.outcome.value.checkoutId === f.checkoutId, 'Decline declined another checkout');
  const receipt = res.outcome.value.rejectionReceiptJws;
  expectThat(receipt.split('.').length === 3, 'Decline answered no compact JWS rejection receipt');
  expectThat(decodeJwtPayload(receipt).checkout_id === f.checkoutId, 'the rejection receipt names another checkout');
  expectThat(await answersNotFound(() => wallet.client(f.checkoutUrl).getCheckout({})), 'the checkout_url of a declined checkout did not answer NotFound');
}

/** `wallet_service.forged_url`. */
export async function walletForgedUrl(ctx: ConformanceContext): Promise<void> {
  const wallet = walletOf(ctx);
  const f = await fixedHandoff(ctx, 'forged');
  const shown = await wallet.picture(f.checkoutUrl);
  const forged = forgedUrl(f.checkoutUrl);
  expectThat(await answersNotFound(() => wallet.client(forged).getCheckout({})), 'GetCheckout at a forged checkout_url did not answer NotFound');
  const {jws} = await wallet.mandate(shown);
  expectThat(await answersNotFound(() => wallet.submit(forged, shown, jws)), 'SubmitApproval at a forged checkout_url did not answer NotFound');
  expectThat(await answersNotFound(() => wallet.client(forged).decline({})), 'Decline at a forged checkout_url did not answer NotFound');
  expectThat((await wallet.picture(f.checkoutUrl)).checkoutId === f.checkoutId, 'the real checkout_url stopped answering after the forged calls');
}

/** `wallet_service.wallet_not_accepted`. */
export async function walletNotAccepted(ctx: ConformanceContext): Promise<void> {
  const wallet = walletOf(ctx);
  const f = await fixedHandoff(ctx, 'not_accepted');
  const shown = await wallet.picture(f.checkoutUrl);
  const stranger = {key: await generateLaneKeyPair(), issuer: `https://unaccepted-wallet-${ctx.run}.conformance.invalid`};
  expectThat(!shown.acceptedWallets.includes(stranger.issuer), 'the cart accepts an unknown wallet');
  const res = await wallet.submit(f.checkoutUrl, shown, (await wallet.mandate(shown, {as: stranger})).jws);
  expectThat(caseOf(res) === 'refusal:wallet_not_accepted', `SubmitApproval from an unaccepted wallet answered ${caseOf(res)}, expected refusal:wallet_not_accepted`);
  expectThat(f.ran() === 0 && (await wallet.picture(f.checkoutUrl)).checkoutId === f.checkoutId, 'the refused approval changed the checkout');
}

/** `wallet_service.supported_payment_methods`. */
export async function walletSupportedPaymentMethods(ctx: ConformanceContext): Promise<void> {
  const wallet = walletOf(ctx);
  const own = ctx.options.wallet!;
  const hosted = ctx.provider.processor?.hostedWallet?.issuer;
  const f = await fixedHandoff(ctx, 'methods', [own]);
  expectThat(f.offered.every((w) => w.tool === own.wallet!.approvalMcpTool), 'the handoff offers a payment method that the merchant does not support');
  const shown = await wallet.picture(f.checkoutUrl);
  expectThat(stableList(shown.acceptedWallets) === stableList([own.keys!.issuer]), `the cart accepts [${shown.acceptedWallets.join(', ')}], expected only the wallet of the merchant`);
  const outsiders = [{key: await generateLaneKeyPair(), issuer: `https://external-wallet-${ctx.run}.conformance.invalid`}, ...(hosted ? [{key: await generateLaneKeyPair(), issuer: hosted}] : [])];
  for (const outsider of outsiders) {
    const res = await wallet.submit(f.checkoutUrl, shown, (await wallet.mandate(shown, {as: outsider})).jws);
    expectThat(caseOf(res) === 'refusal:wallet_not_accepted', `SubmitApproval from ${outsider.issuer === hosted ? 'the disabled hosted card checkout' : 'an external wallet'} answered ${caseOf(res)}, expected refusal:wallet_not_accepted`);
  }
  expectThat(f.ran() === 0, 'a refused approval ran the paid tool');
  await wallet.approve(f.checkoutUrl);
  const out = await f.call();
  expectThat(!out.isError && f.ran() === 1, `the call approved by a supported wallet answered ${textOf(out)}`);
  if (!hosted) return;
  const card = await fixedHandoff(ctx, 'methods_card', [own, HOSTED_CARD_CHECKOUT]);
  const accepted = (await wallet.picture(card.checkoutUrl)).acceptedWallets;
  expectThat(stableList(accepted) === stableList([own.keys!.issuer, hosted]), `a cart with the hosted card checkout accepts [${accepted.join(', ')}], expected the wallet and the hosted wallet`);
}

const stableList = (list: readonly string[]): string => JSON.stringify([...list].sort());

/** `wallet_service.revoke`. */
export async function walletRevoke(ctx: ConformanceContext): Promise<void> {
  const wallet = walletOf(ctx);
  const {client} = merchantOf(ctx, 'revoke');
  const quote = client.quote(`metered-${ctx.run}`);
  await quote.add({id: 'conformance-metered', title: 'Metered work', price: price.variable('Billed per job', {maxCentsPerCharge: 300, expectedCents: 300})});
  await quote.freeze();
  const h = await checkoutHandoff(quote);
  const approved = await wallet.approve(h.checkoutUrl);
  const paid = await quote.checkout();
  await paid.emitCharge({lineItemId: 'conformance-metered', amountCents: 100, idempotencyKey: `${paid.checkoutId}:before`});
  const shown = await wallet.picture(h.checkoutUrl);
  const res = await wallet.revoke(h.checkoutUrl, shown, approved.paymentMandateId);
  if (res.outcome.case !== 'revoked') throw new CheckFailed(`Revoke answered ${caseOf(res)}, expected revoked`);
  expectThat(Number(res.outcome.value.recordedCents) === 100, `Revoke reports ${res.outcome.value.recordedCents} recorded cents, expected 100`);
  const after = await paid.emitCharge({lineItemId: 'conformance-metered', amountCents: 100, idempotencyKey: `${paid.checkoutId}:after`}).then(
    () => true,
    () => false,
  );
  expectThat(!after, 'the processor recorded a charge after the wallet revoked the budget');
  expectThat(await answersNotFound(() => wallet.client(h.checkoutUrl).getCheckout({})), 'the checkout_url of a revoked checkout did not answer NotFound');
}

async function deliveryFor(read: () => readonly ReceivedWebhook[], checkoutUrl: string): Promise<ReceivedWebhook | undefined> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const found = read().find((d) => (JSON.parse(d.rawBody) as {data?: {checkoutUrl?: string}}).data?.checkoutUrl === checkoutUrl);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return undefined;
}

/** `wallet_service.reauthorization_webhook`. */
export async function walletReauthorizationWebhook(ctx: ConformanceContext): Promise<void> {
  const receiver = ctx.options.walletWebhook;
  if (!receiver) throw new CheckUnsupported('no walletWebhook: configure the processor with the webhook of a receiver and pass it');
  const v = await variableToTopUp(ctx, 'webhook');
  const delivery = await deliveryFor(() => receiver.deliveries(), v.checkoutUrl);
  if (!delivery) throw new CheckFailed('the processor posted no checkout.reauthorization_requested for the checkout_url of the top-up');
  try {
    verifyWebhook({rawBody: delivery.rawBody, headers: delivery.headers, secret: receiver.secret});
  } catch (err) {
    throw new CheckFailed(`the reauthorization webhook does not verify: ${err instanceof Error ? err.message : String(err)}`);
  }
  const body = JSON.parse(delivery.rawBody) as {type: string; data: {reauthorizationId?: string; requestedBudgetCents?: string | number}};
  expectThat(body.type === 'checkout.reauthorization_requested', `the webhook has the type ${body.type}`);
  expectThat(body.data.reauthorizationId === v.shown.topUp!.reauthorizationId, 'the webhook names another top-up than GetCheckout');
  expectThat(Number(body.data.requestedBudgetCents) === Number(v.shown.topUp!.requestedBudgetCents), 'the webhook requests another budget than GetCheckout');
}

/** `subscription.lifecycle`. */
export async function subscriptionLifecycle(ctx: ConformanceContext): Promise<void> {
  const wallet = walletOf(ctx);
  const {client} = merchantOf(ctx, 'subscription');
  const quote = client.quote(`plan-${ctx.run}`);
  await quote.add({id: 'conformance-plan', title: 'Conformance plan', price: price.recurring(500, 'MONTHLY')});
  await quote.freeze();
  const h = await checkoutHandoff(quote);
  await wallet.approve(h.checkoutUrl);
  const paid = await quote.checkout();
  await optional('the subscription start', () => paid.emitCharge({lineItemId: 'conformance-plan', idempotencyKey: `${paid.checkoutId}:plan`}));
  const cancelled = await optional('the subscription cancel', () => paid.cancelSubscription({lineItemId: 'conformance-plan'}));
  expectThat(cancelled.ok, `cancelSubscription answered ${cancelled.ok ? '' : `${cancelled.errorCode}: ${cancelled.message}`}`);
}

/** `dispute.attribution`. */
export async function disputeAttribution(ctx: ConformanceContext): Promise<void> {
  const openDispute = ctx.options.openDispute;
  if (!openDispute) throw new CheckUnsupported('no openDispute: the suite cannot play the card network');
  const wallet = walletOf(ctx);
  const f = await fixedHandoff(ctx, 'dispute');
  await wallet.approve(f.checkoutUrl);
  const out = await f.call();
  const disputeId = await openDispute(f.checkoutId);
  const disputes = f.m.lane.disputes;
  const verified = await optional('the dispute evidence', () => disputes.submitEvidence(disputeId, {action: 'contest', summary: 'The report was delivered.', evidence: evidenceOf(out)}));
  expectThat(verified.attributionStatus === 'verified', `evidence of the delivered output answered ${verified.attributionStatus}, expected verified`);
  const mismatch = await disputes.submitEvidence(disputeId, {action: 'contest', summary: 'Another payload.', evidence: 'tampered payload'});
  expectThat(mismatch.attributionStatus === 'mismatch', `evidence of another output answered ${mismatch.attributionStatus}, expected mismatch`);
  const unknown = await disputes.submitEvidence(`dsp_conformance_unknown_${ctx.run}`, {action: 'contest', summary: 'x', evidence: 'x'}).then(
    () => 'answered',
    (err: unknown) => codeOf(err) ?? String(err),
  );
  expectThat(unknown === 'not_found', `evidence for an unknown dispute answered ${unknown}, expected not_found`);
}
