import {computeProofHash, defineLineItem, price, type CallerIdentity, type LanePayments, type McpToolResult, type VariableBudget} from '@getonlane/mcp-payments';
import {z} from 'zod';
import {callerRequestOf} from './caller.js';
import {LANGUAGES, MAX_CENTS_PER_CALL, MAX_WORDS, detectLanguage, priceCents, translateText, wordCount, type TargetLanguage} from './translate.js';

type CallIdContext = {req: {raw: Request}};

const CALL_IDS = new WeakMap<Request, string>();

const jsonRpcId = (request: Request): Promise<unknown> =>
  request
    .clone()
    .json()
    .then(
      (body: unknown) => (body as {id?: unknown} | null)?.id,
      () => undefined,
    );

/**
 * HTTP middleware for `server.use(...)` that records the call id of a POST request: its `Mcp-Session-Id` and its
 * JSON-RPC request `id`. A request without a session id gets none.
 */
export function callIdMiddleware() {
  return async (c: CallIdContext, next: () => Promise<void>): Promise<void> => {
    const raw = c.req.raw;
    const session = raw.method === 'POST' ? raw.headers.get('mcp-session-id') : null;
    const id = session ? await jsonRpcId(raw) : undefined;
    if (session && (typeof id === 'number' || (typeof id === 'string' && id !== ''))) CALL_IDS.set(raw, `${session}:${id}`);
    await next();
  };
}

/** Answers the call id that `callIdMiddleware` recorded for a tool call context, or `undefined` when absent. */
export function callIdOf(ctx: unknown): string | undefined {
  const request = callerRequestOf(ctx)?.request;
  return request ? CALL_IDS.get(request) : undefined;
}

export const TRANSLATION_BUDGET = {name: 'translation', maximumTotalCents: 500} as const satisfies VariableBudget;

export const TRANSLATION = defineLineItem({
  id: 'document-translation',
  title: 'Document translation',
  description: 'Translation of one text, billed by its length: $0.10 per 100 words.',
});

const TEXT = z.string().trim().min(1).max(20_000);

export const detectLanguageTool = {
  name: 'detect_language',
  description: 'Detect the language of a text before you translate it. Free.',
  schema: z.object({text: TEXT.describe('The text to inspect.')}),
};

export const translateTool = {
  name: 'translate',
  description: `Translate a text from English into Spanish, French or German. $0.10 per 100 words (at least $0.01, at most $0.50 for ${MAX_WORDS} words), drawn from your translation budget. The first call asks the buyer to approve a $5.00 budget.`,
  schema: z.object({
    text: TEXT.refine((t) => wordCount(t) <= MAX_WORDS, `at most ${MAX_WORDS} words per call; split longer documents`).describe(`The English text to translate, up to ${MAX_WORDS} words.`),
    target_language: z.enum(Object.keys(LANGUAGES) as [TargetLanguage, ...TargetLanguage[]]).describe('ISO 639-1 code of the language to translate into.'),
  }),
};

export const finishTask = {
  name: 'finish_task',
  description: 'Close your translation budget when the document is done. Lane releases what you did not spend.',
  schema: z.object({}),
};

type CallerOf<Ctx> = (ctx: Ctx) => CallerIdentity | null | Promise<CallerIdentity | null>;

const text = (value: unknown, isError = false): McpToolResult => ({
  ...(isError ? {isError} : {}),
  content: [{type: 'text', text: JSON.stringify(value)}],
});

export function translationTools<Ctx>(lane: LanePayments<Ctx>, callerOf: CallerOf<Ctx>) {
  return {
    detect_language: async (args: z.output<typeof detectLanguageTool.schema>): Promise<McpToolResult> => text(detectLanguage(args.text)),
    translate: lane.paidTool<z.output<typeof translateTool.schema>>(
      {
        name: translateTool.name,
        description: translateTool.description,
        inputSchema: z.toJSONSchema(translateTool.schema) as Record<string, unknown>,
        item: TRANSLATION,
        price: price.variable('$0.10 per 100 words, at most $0.50 per call', {maxCentsPerCharge: MAX_CENTS_PER_CALL}),
      },
      async (args, call) => {
        const words = wordCount(args.text);
        if (words > MAX_WORDS) return text({error: 'text_too_long', words, max_words: MAX_WORDS}, true);
        const source = detectLanguage(args.text).language;
        if (source !== 'en' && source !== args.target_language) return text({error: 'unsupported_source_language', source_language: source, supported: ['en']}, true);
        const translated = source === args.target_language ? {text: args.text, translated_words: 0} : translateText(args.text, args.target_language);
        const cents = source === args.target_language ? 0 : priceCents(words);
        call.charge({cents});
        call.evidence(await computeProofHash(translated.text));
        return {
          source_language: source,
          target_language: args.target_language,
          words,
          translated_words: translated.translated_words,
          charged_cents: cents,
          translated_text: translated.text,
        };
      },
    ),
    finish_task: async (_args: z.output<typeof finishTask.schema>, ctx: Ctx): Promise<McpToolResult> => {
      const caller = await callerOf(ctx);
      if (!caller) return text({error: 'caller_unauthenticated'}, true);
      const released = await lane.release(caller);
      return released.ok ? released.result : released.response;
    },
  };
}
