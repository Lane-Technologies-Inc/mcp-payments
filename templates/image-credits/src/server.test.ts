import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {createLanePayments, type CallerIdentity, type McpToolResult} from '@getonlane/mcp-payments';
import {templateProcessor} from '../../../packages/mcp-payments/fixtures/template-processor.fixture.js';
import {createCreditLedger} from './credits.js';
import {SIZES, renderImage} from './images.js';
import {PACKS, creditTools, generateImage} from './tools.js';

const RESOURCE = new URL('https://images.example.com/mcp');
type Ctx = {caller: CallerIdentity | null};
const ALICE: Ctx = {caller: {sub: 'user_alice'}};
const BOB: Ctx = {caller: {sub: 'user_bob'}};
const body = (r: McpToolResult) => JSON.parse((r.content[0] as {text: string}).text) as Record<string, unknown>;
const PROMPT = {prompt: 'a lighthouse at dusk, watercolor', size: '1024x1024' as const};

async function setup() {
  const processor = await templateProcessor(RESOURCE);
  const lane = createLanePayments<Ctx>({
    clientId: 'mcpc_images',
    clientSecret: 'mcps_test_images',
    resource: RESOURCE,
    fetchImpl: processor.fetchImpl,
    resolveCaller: (ctx) => ctx.caller,
  });
  const ledger = createCreditLedger();
  const tools = creditTools(lane, ledger, (ctx: Ctx) => ctx.caller);
  const buy = async (purchase_id: string, ctx: Ctx = ALICE, pack: 'starter' | 'studio' = 'starter') => {
    const handoff = body(await tools.buy_credits({pack, purchase_id}, ctx));
    await processor.approve(String(handoff.checkout_id));
    return body(await tools.buy_credits({pack, purchase_id}, ctx));
  };
  return {processor, ledger, tools, buy};
}

describe('the image-credits template', () => {
  it('answers a short balance with a normal result that names buy_credits, and opens no checkout', async () => {
    const {processor, tools} = await setup();
    const answer = await tools.generate_image(PROMPT, ALICE);
    expect(answer.isError).toBeUndefined();
    expect(body(answer)).toMatchObject({status: 'insufficient_credits', balance: 0, cost: SIZES['1024x1024'], next_step: expect.stringContaining('buy_credits')});
    expect(body(answer).packs).toEqual([
      {pack: 'starter', credits: 100, price_cents: 500},
      {pack: 'studio', credits: 500, price_cents: 2000},
    ]);
    expect(processor.checkouts.size).toBe(0);
  });

  it('adds the pack to the balance of the paying caller only after approval, then bills and closes the purchase', async () => {
    const {processor, ledger, tools, buy} = await setup();
    expect(body(await tools.buy_credits({pack: 'studio', purchase_id: 'p1'}, ALICE))).toMatchObject({status: 'payment_required', maximum_total_cents: 2000});
    expect(ledger.balance('user_alice')).toBe(0);
    await processor.approve(processor.only().checkoutId);
    expect(body(await tools.buy_credits({pack: 'studio', purchase_id: 'p1'}, ALICE))).toEqual({pack: 'studio', credits_added: 500, balance: 500});
    const held = processor.only();
    expect(held.charges.map((c) => [c.lineItemId, c.amountCents])).toEqual([[PACKS.studio.item.id, 2000]]);
    expect(held.closed?.proofHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    await buy('p2', BOB);
    expect(ledger.balance('user_bob')).toBe(100);
  });

  it('spends the credits of the size on each image, and answers a deterministic image', async () => {
    const {ledger, tools, buy} = await setup();
    await buy('p1');
    const image = body(await tools.generate_image(PROMPT, ALICE));
    const expected = renderImage(PROMPT.prompt, PROMPT.size);
    expect(image).toEqual({...expected, credits_spent: SIZES['1024x1024'], balance: 100 - SIZES['1024x1024']});
    expect(image.mime_type).toBe('image/svg+xml');
    expect(String(image.data_url)).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(Buffer.from(String(image.data_url).split(',')[1]!, 'base64').toString()).toContain('width="1024" height="1024"');
    expect(renderImage(PROMPT.prompt, PROMPT.size)).toEqual(expected);
    expect(renderImage('a fox in snow', '512x512').image_id).not.toBe(expected.image_id);
    expect(ledger.balance('user_alice')).toBe(100 - SIZES['1024x1024']);
  });

  it('reads the balance for free', async () => {
    const {tools, buy} = await setup();
    expect(body(await tools.credit_balance({}, ALICE))).toEqual({balance: 0, prices: SIZES});
    await buy('p1');
    expect(body(await tools.credit_balance({}, ALICE))).toMatchObject({balance: 100});
  });

  it('makes two purchases of one pack two carts through purchase_id, and the retry of one purchase the same cart', async () => {
    const {processor, ledger, buy} = await setup();
    await buy('p1');
    await buy('p2');
    const quoteIds = processor.freezes.map((f) => f.quoteId);
    expect(quoteIds).toHaveLength(4);
    expect(quoteIds[0]).toBe(quoteIds[1]);
    expect(quoteIds[2]).toBe(quoteIds[3]);
    expect(quoteIds[0]).not.toBe(quoteIds[2]);
    expect(ledger.balance('user_alice')).toBe(200);
  });

  it('grants the credits of one purchase once, and spends with one check', () => {
    const ledger = createCreditLedger();
    expect(ledger.grant('user_alice', 100, 'chk_1')).toBe(100);
    expect(ledger.grant('user_alice', 100, 'chk_1')).toBe(100);
    expect(ledger.spend('user_alice', 101)).toBe(false);
    expect(ledger.spend('user_alice', 100)).toBe(true);
    expect(() => ledger.grant('user_alice', 0, 'chk_2')).toThrow(RangeError);
  });

  it('refuses a credit-gated call without a caller, and accepts only a listed size', async () => {
    const {tools} = await setup();
    const answer = await tools.generate_image(PROMPT, {caller: null});
    expect(answer.isError).toBe(true);
    expect(body(answer)).toEqual({error: 'caller_unauthenticated'});
    expect(generateImage.schema.safeParse({...PROMPT, size: '4096x4096'}).success).toBe(false);
  });

  it('starts from readTemplateConfig and serves demo sessions', () => {
    const server = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
    expect(server).toContain('readTemplateConfig()');
    expect(server).toContain('callerResolver(requestAuthenticator(config))');
    expect(server).toContain('creditTools(lane, ledger, callerOf)');
    expect(server).toContain('server.use(demoSessions())');
    expect(server).not.toContain('console.');
    expect(server).not.toMatch(/localhost/);
  });
});
