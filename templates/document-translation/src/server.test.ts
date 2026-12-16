import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {computeProofHash, createLanePayments, type CallerIdentity, type McpToolResult} from '@getonlane/mcp-payments';
import {templateProcessor} from '../../../packages/mcp-payments/fixtures/template-processor.fixture.js';
import {MAX_WORDS, detectLanguage, priceCents, translateText, wordCount} from './translate.js';
import {TRANSLATION, TRANSLATION_BUDGET, translateTool, translationTools} from './tools.js';

const RESOURCE = new URL('https://translate.example.com/mcp');
type Ctx = {caller: CallerIdentity | null};
const ALICE: Ctx = {caller: {sub: 'user_alice'}};
const body = (r: McpToolResult) => JSON.parse((r.content[0] as {text: string}).text) as Record<string, unknown>;
const TEXT = 'Thank you for your order. Your package will arrive tomorrow.';

async function setup() {
  const processor = await templateProcessor(RESOURCE);
  const lane = createLanePayments<Ctx>({
    clientId: 'mcpc_translate',
    clientSecret: 'mcps_test_translate',
    resource: RESOURCE,
    fetchImpl: processor.fetchImpl,
    resolveCaller: (ctx) => ctx.caller,
    variableBudget: TRANSLATION_BUDGET,
  });
  const tools = translationTools(lane, (ctx: Ctx) => ctx.caller);
  const approveAll = async () => {
    for (const held of processor.checkouts.values()) if (held.state === 'awaiting_approval') await processor.approve(held.checkoutId);
  };
  return {processor, tools, approveAll};
}

describe('the document-translation template', () => {
  it('detects the language of a text for free and opens no checkout', async () => {
    const {processor, tools} = await setup();
    expect(body(await tools.detect_language({text: TEXT}))).toMatchObject({language: 'en', name: 'English'});
    expect(body(await tools.detect_language({text: 'Gracias por su pedido. El paquete llega mañana.'}))).toMatchObject({language: 'es'});
    expect(body(await tools.detect_language({text: 'Merci pour votre commande, le colis arrive demain.'}))).toMatchObject({language: 'fr'});
    expect(body(await tools.detect_language({text: '12345 !!!'}))).toMatchObject({language: 'und'});
    expect(processor.checkouts.size).toBe(0);
  });

  it('asks for one translation budget before any translation runs', async () => {
    const {processor, tools} = await setup();
    expect(body(await tools.translate({text: TEXT, target_language: 'es'}, ALICE))).toMatchObject({
      status: 'payment_required',
      maximum_total_cents: TRANSLATION_BUDGET.maximumTotalCents,
    });
    expect(processor.only().quoteId).toBe(`paid@${TRANSLATION_BUDGET.name}`);
    expect(processor.only().cart.line_items.map((l) => l.id)).toEqual([TRANSLATION.id]);
  });

  it('bills each translation by its length, with the proof hash of the translated text', async () => {
    const {processor, tools, approveAll} = await setup();
    await tools.translate({text: TEXT, target_language: 'es'}, ALICE);
    await approveAll();
    const answer = body(await tools.translate({text: TEXT, target_language: 'es'}, ALICE));
    const expected = translateText(TEXT, 'es');
    expect(answer).toMatchObject({source_language: 'en', target_language: 'es', words: 10, charged_cents: 1, translated_text: expected.text});
    expect(expected.text).toContain('Gracias');
    expect(processor.only().charges.map((c) => [c.lineItemId, c.amountCents, c.proofHash, c.toolName])).toEqual([
      [TRANSLATION.id, 1, computeProofHash(expected.text), 'translate'],
    ]);
  });

  it('prices $0.10 per 100 words, at least one cent and at most $0.50 per call', () => {
    expect(priceCents(1)).toBe(1);
    expect(priceCents(10)).toBe(1);
    expect(priceCents(149)).toBe(15);
    expect(priceCents(MAX_WORDS)).toBe(50);
    expect(wordCount('  one two\nthree  ')).toBe(3);
  });

  it('refuses a text over the word limit and bills nothing for it', async () => {
    const {processor, tools, approveAll} = await setup();
    const long = Array.from({length: MAX_WORDS + 1}, () => 'order').join(' ');
    expect(translateTool.schema.safeParse({text: long, target_language: 'fr'}).success).toBe(false);
    await tools.translate({text: TEXT, target_language: 'fr'}, ALICE);
    await approveAll();
    const refused = await tools.translate({text: long, target_language: 'fr'}, ALICE);
    expect(refused.isError).toBe(true);
    expect(body(refused)).toMatchObject({error: 'text_too_long', max_words: MAX_WORDS});
    expect(processor.only().charges).toEqual([]);
  });

  it('releases the budget on finish_task, and the next call asks for a new approval', async () => {
    const {processor, tools, approveAll} = await setup();
    await tools.translate({text: TEXT, target_language: 'de'}, ALICE);
    await approveAll();
    await tools.translate({text: TEXT, target_language: 'de'}, ALICE);
    const first = processor.only();
    expect(body(await tools.finish_task({}, ALICE))).toMatchObject({checkout_id: first.checkoutId});
    expect(first.state).toBe('closed');
    const again = body(await tools.translate({text: TEXT, target_language: 'de'}, ALICE));
    expect(again).toMatchObject({status: 'payment_required'});
    expect(again.checkout_id).not.toBe(first.checkoutId);
    const anonymous = await tools.finish_task({}, {caller: null});
    expect(body(anonymous)).toMatchObject({error: 'caller_unauthenticated'});
  });

  it('keeps every word it has no glossary entry for, and translates nothing into the source language', () => {
    expect(translateText('Your Zorblax order', 'fr')).toMatchObject({text: 'Votre Zorblax commande', translated_words: 2, total_words: 3});
    expect(translateText(TEXT, 'en').text).toBe(TEXT);
    expect(detectLanguage('the order and the package').language).toBe('en');
  });

  it('starts from readTemplateConfig with the shared budget and serves demo sessions', () => {
    const server = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
    expect(server).toContain('readTemplateConfig()');
    expect(server).toContain('callerResolver(requestAuthenticator(config))');
    expect(server).toContain('variableBudget: TRANSLATION_BUDGET');
    expect(server).toContain('server.use(demoSessions())');
    expect(server).not.toContain('console.');
    expect(server).not.toMatch(/localhost/);
  });
});
