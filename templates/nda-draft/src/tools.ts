import {defineLineItem, type LanePayments, type McpToolResult} from '@getonlane/mcp-payments';
import {z} from 'zod';
import {DOCUMENT_TEMPLATES, GOVERNING_LAWS, draftNda, type GoverningLaw} from './nda.js';

export const NDA = defineLineItem({
  id: 'mutual-nda',
  title: 'Mutual NDA draft',
  description: 'One mutual non-disclosure agreement drafted for the two named parties, ready for signature.',
});
export const NDA_PRICE_CENTS = 1500;

export const listTemplates = {
  name: 'list_templates',
  description: 'List the contract templates this server drafts, with the price, the drafting tool and the supported governing laws of each. Free.',
  schema: z.object({}),
};

export const draftNdaTool = {
  name: 'draft_nda',
  description:
    'Draft a mutual non-disclosure agreement between two parties, ready for signature ($15.00 per draft). The first call answers payment_required with a checkout link; call again with the same arguments after the buyer approves.',
  schema: z.object({
    party_a: z.string().trim().min(1).max(200).describe('Legal name of the first party, for example "Northwind Robotics, Inc."'),
    party_b: z.string().trim().min(1).max(200).describe('Legal name of the second party.'),
    term_months: z.number().int().min(1).max(60).describe('How long the agreement and its confidentiality duties last, in months.'),
    governing_law: z.enum(Object.keys(GOVERNING_LAWS) as [GoverningLaw, ...GoverningLaw[]]).describe('The jurisdiction whose law governs the agreement.'),
  }),
};

const text = (value: unknown): McpToolResult => ({content: [{type: 'text', text: JSON.stringify(value)}]});

export function ndaTools<Ctx>(lane: LanePayments<Ctx>) {
  return {
    list_templates: async (): Promise<McpToolResult> => text({templates: DOCUMENT_TEMPLATES}),
    draft_nda: lane.paidTool<z.output<typeof draftNdaTool.schema>>(
      {
        name: draftNdaTool.name,
        description: draftNdaTool.description,
        inputSchema: z.toJSONSchema(draftNdaTool.schema) as Record<string, unknown>,
        item: NDA,
        price: NDA_PRICE_CENTS,
      },
      (args) => draftNda(args),
    ),
  };
}
