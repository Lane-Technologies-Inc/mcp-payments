import {RefusalCode} from '@getonlane/mcp-payments-proto/common/v1';
import {QuoteService} from '@getonlane/mcp-payments-proto/merchant/v1';
import {describe, expect, it} from 'vitest';
import {createLanePayments, type CallerIdentity} from '../index.js';
import {laneMock} from '../../fixtures/lane-mock.fixture.js';
import {listedToolContractHash} from './discovery.js';
import {failureOf} from '../../fixtures/not-admitted.fixture.js';

const RESOURCE = new URL('https://contracts.unit.example/mcp');
const ALICE: CallerIdentity = {sub: 'usr_contract', clientResource: 'https://agent.example/mcp'};
type Extra = {caller: CallerIdentity | null};
const refused = async () => ({outcome: {case: 'refusal' as const, value: {code: RefusalCode.QUOTE_EMPTY, message: 'stop here'}}});

function lane() {
  const mock = laneMock((on) => on.service(QuoteService, {freezeQuote: refused}));
  const payments = createLanePayments<Extra>({
    clientId: 'mcpc_contract',
    clientSecret: 'mcps_test_contract',
    resource: RESOURCE,
    fetchImpl: mock.fetch,
    resolveCaller: (x) => x.caller,
  });
  const hashes = () =>
    mock.calls
      .filter((c) => c.rpc === 'FreezeQuote')
      .map((c) => (c.request.toolBinding as {contractHash?: string} | undefined)?.contractHash ?? null);
  return {payments, hashes};
}

describe('a tool contract hash rides only on the wrapper that registered it', () => {
  it('has no public registerTools', () => {
    expect('registerTools' in lane().payments).toBe(false);
  });

  it('sends the listed contract hash from lane.paidTool, and none from a raw freeze that names the same tool', async () => {
    const {payments, hashes} = lane();
    const definition = {name: 'report', description: 'v1', inputSchema: {type: 'object'}};
    const run = payments.paidTool({...definition, price: 500}, () => 'ok');
    await run({ticker: 'AAPL'}, {caller: ALICE});
    await failureOf(payments.as(ALICE).quote('q_raw').freeze({tool: 'report', args: {ticker: 'AAPL'}, price: 500}));
    const [wrapped, raw] = hashes();
    expect(wrapped).toBe(await listedToolContractHash(RESOURCE, definition));
    expect(raw ?? '').toBe('');
  });

  it('sends the contract hash of a lane.tool from ctx.quote(id).freeze only when the binding names that tool', async () => {
    const {payments, hashes} = lane();
    const definition = {name: 'plan', description: 'v1', inputSchema: {type: 'object'}};
    const run = payments.tool<{other: boolean}>(definition, async (args, ctx) => {
      await ctx.quote('q_tool').freeze({tool: args.other ? 'other_tool' : 'plan', args, price: 300});
      return 'never';
    });
    await run({other: false}, {caller: ALICE});
    await run({other: true}, {caller: ALICE});
    const [own, other] = hashes();
    expect(own).toBe(await listedToolContractHash(RESOURCE, definition));
    expect(other ?? '').toBe('');
  });
});
