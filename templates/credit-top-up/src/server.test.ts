import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {createLanePayments, type CallerIdentity, type McpToolResult} from '@getonlane/mcp-payments';
import {templateProcessor} from '../../../packages/mcp-payments/fixtures/template-processor.fixture.js';
import {createCreditLedger} from './credits.js';
import {EXTRACT_COST_CREDITS, PACKS, creditTools} from './tools.js';

const RESOURCE = new URL('https://extract.example.com/mcp');
type Ctx = {caller: CallerIdentity | null};
const ALICE: Ctx = {caller: {sub: 'user_alice'}};
const BOB: Ctx = {caller: {sub: 'user_bob'}};
const body = (r: McpToolResult) => JSON.parse((r.content[0] as {text: string}).text) as Record<string, unknown>;

async function setup() {
  const processor = await templateProcessor(RESOURCE);
  const lane = createLanePayments<Ctx>({
    clientId: 'mcpc_extract',
    clientSecret: 'mcps_test_extract',
    resource: RESOURCE,
    fetchImpl: processor.fetchImpl,
    resolveCaller: (ctx) => ctx.caller,
  });
  const ledger = createCreditLedger();
  const extracted: string[] = [];
  const tools = creditTools(lane, ledger, async (url) => {
    extracted.push(url);
    return {title: 'Example'};
  }, (ctx: Ctx) => ctx.caller);
  const buy = async (purchase_id: string, ctx: Ctx = ALICE) => {
    const handoff = body(await tools.buy_credits({pack: 'starter', purchase_id}, ctx));
    await processor.approve(String(handoff.checkout_id));
    return body(await tools.buy_credits({pack: 'starter', purchase_id}, ctx));
  };
  return {processor, ledger, tools, extracted, buy};
}

describe('the credit-top-up template', () => {
  it('answers a short balance with a normal result that names buy_credits, and opens no checkout', async () => {
    const {processor, tools, extracted} = await setup();
    const answer = await tools.extract_website({url: 'https://shop.example.com/'}, ALICE);
    expect(answer.isError).toBeUndefined();
    expect(body(answer)).toMatchObject({status: 'insufficient_credits', balance: 0, cost: EXTRACT_COST_CREDITS, next_step: expect.stringContaining('buy_credits')});
    expect(body(answer).packs).toEqual([
      {pack: 'starter', credits: 100, price_cents: 500},
      {pack: 'pro', credits: 1000, price_cents: 4000},
    ]);
    expect(processor.checkouts.size).toBe(0);
    expect(extracted).toEqual([]);
  });

  it('adds the pack to the balance of the paying caller only after approval, then bills and closes the purchase', async () => {
    const {processor, ledger, tools, buy} = await setup();
    expect(body(await tools.buy_credits({pack: 'starter', purchase_id: 'p1'}, ALICE))).toMatchObject({status: 'payment_required', maximum_total_cents: 500});
    expect(ledger.balance('user_alice')).toBe(0);
    await processor.approve(processor.only().checkoutId);
    expect(body(await tools.buy_credits({pack: 'starter', purchase_id: 'p1'}, ALICE))).toEqual({pack: 'starter', credits_added: 100, balance: 100});
    const held = processor.only();
    expect(held.charges.map((c) => [c.lineItemId, c.amountCents])).toEqual([[PACKS.starter.item.id, 500]]);
    expect(held.closed?.proofHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(ledger.balance('user_bob')).toBe(0);
    await buy('p2', BOB);
    expect(ledger.balance('user_bob')).toBe(100);
  });

  it('spends credits on a credit-gated tool once the balance covers it', async () => {
    const {ledger, tools, extracted, buy} = await setup();
    await buy('p1');
    expect(body(await tools.extract_website({url: 'https://shop.example.com/'}, ALICE))).toEqual({
      url: 'https://shop.example.com/',
      fields: {title: 'Example'},
      credits_spent: EXTRACT_COST_CREDITS,
      balance: 100 - EXTRACT_COST_CREDITS,
    });
    expect(ledger.balance('user_alice')).toBe(100 - EXTRACT_COST_CREDITS);
    expect(extracted).toEqual(['https://shop.example.com/']);
  });

  it('makes two purchases of one pack two carts through purchase_id, and the retry of one purchase the same cart', async () => {
    const {processor, ledger, buy} = await setup();
    await buy('p1');
    await buy('p2');
    const quoteIds = processor.freezes.map((f) => f.quoteId);
    expect(quoteIds).toHaveLength(4);
    expect(quoteIds.every((id) => /^buy_credits:[0-9a-f]{64}$/.test(id))).toBe(true);
    expect(quoteIds[0]).toBe(quoteIds[1]);
    expect(quoteIds[2]).toBe(quoteIds[3]);
    expect(quoteIds[0]).not.toBe(quoteIds[2]);
    expect(processor.checkouts.size).toBe(2);
    expect(ledger.balance('user_alice')).toBe(200);
  });

  it('grants the credits of one purchase once', () => {
    const ledger = createCreditLedger();
    expect(ledger.grant('user_alice', 100, 'chk_1')).toBe(100);
    expect(ledger.grant('user_alice', 100, 'chk_1')).toBe(100);
    expect(ledger.spend('user_alice', 101)).toBe(false);
    expect(ledger.spend('user_alice', 100)).toBe(true);
    expect(ledger.balance('user_alice')).toBe(0);
    expect(() => ledger.grant('user_alice', 0, 'chk_2')).toThrow(RangeError);
    expect(() => ledger.spend('user_alice', -1)).toThrow(RangeError);
  });

  it('refuses a credit-gated call without a caller', async () => {
    const {tools} = await setup();
    const answer = await tools.extract_website({url: 'https://shop.example.com/'}, {caller: null});
    expect(answer.isError).toBe(true);
    expect(body(answer)).toEqual({error: 'caller_unauthenticated'});
  });

  it('starts from readTemplateConfig and resolves the caller through authenticateRequest', () => {
    const server = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
    expect(server).toContain('readTemplateConfig()');
    expect(server).toContain("from './caller.js'");
    expect(server).toContain('creditTools(lane, ledger, extractPage, callerOf)');
    expect(server).not.toMatch(/localhost/);
  });
});
