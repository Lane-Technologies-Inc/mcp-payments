import {MCPServer} from 'mcp-use';
import {expect, it} from 'vitest';
import {registerDraftNda} from './register.js';

const TERMS = {party_a: 'Northwind Robotics, Inc.', party_b: 'Bluefin Analytics LLC', term_months: 24, governing_law: 'delaware'};

it('gives the paid tool the retry metadata of its own call', async () => {
  const seen: unknown[] = [];
  const server = new MCPServer({name: 'nda-draft', version: '0.1.0'});
  registerDraftNda(server, (async (_args: unknown, ctx: {_meta?: unknown}) => {
    seen.push(ctx._meta);
    return {content: [{type: 'text', text: 'ok'}]};
  }) as never);
  const handler = server.getHandler();
  const call = async (id: number, ref: string) => {
    const response = await handler(new Request('http://127.0.0.1:3000/mcp', {
      method: 'POST',
      headers: {'content-type': 'application/json', accept: 'application/json, text/event-stream', host: '127.0.0.1:3000'},
      body: JSON.stringify({jsonrpc: '2.0', id, method: 'tools/call', params: {name: 'draft_nda', arguments: TERMS, _meta: {'lane/guestRef': ref}}}),
    }));
    expect(await response.text()).toContain('"text":"ok"');
  };
  await Promise.all([call(1, 'ref_one'), call(2, 'ref_two')]);
  expect(seen).toHaveLength(2);
  expect(seen).toEqual(expect.arrayContaining([
    expect.objectContaining({'lane/guestRef': 'ref_one'}),
    expect.objectContaining({'lane/guestRef': 'ref_two'}),
  ]));
});
