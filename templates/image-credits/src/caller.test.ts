import {randomUUID} from 'node:crypto';
import {McpServer, WebStandardStreamableHTTPServerTransport} from '@modelcontextprotocol/server';
import {MCPServer} from 'mcp-use';
import {describe, expect, it} from 'vitest';
import {z} from 'zod';
import {callerRequestOf, callerResolver, demoSessions, requestAuthenticator, sandboxOnlyDemoCaller, type VerifyToken} from './caller.js';

const DEMO_TOKEN = 'demo_0123456789abcdef';
const SESSION = '3f6c2a1e-8d4b-4c4e-9f7a-0123456789ab';
const SANDBOX = {clientSecret: 'mcps_test_secret_value'};
const LIVE = {clientSecret: 'mcps_live_secret_value'};

const request = (headers: Record<string, string> = {}) => new Request('https://mcp.example.com/mcp', {headers});
const call = (headers: Record<string, string> = {}, sessionId?: string) => ({request: request(headers), ...(sessionId ? {sessionId} : {})});

const startupError = (run: () => unknown): string => {
  try {
    run();
  } catch (err) {
    return (err as Error).message;
  }
  return '';
};

const LEGACY = {accept: 'application/json, text/event-stream', 'content-type': 'application/json'};
const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'inspector', version: '1.0.0'}},
};
const whoami = {jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'whoami', arguments: {}}};
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request('http://localhost:3000/mcp', {method: 'POST', headers: {...LEGACY, ...headers}, body: JSON.stringify(body)});
const subOf = async (res: Response) => /demo:[A-Za-z0-9:._-]+|usr_[a-z]+/.exec(await res.text())?.[0] ?? null;

function mcpUseServer(verify: VerifyToken | null) {
  const callerOf = callerResolver(requestAuthenticator(SANDBOX, verify));
  const server = new MCPServer({name: 'caller-test', version: '0.1.0'});
  server.use(demoSessions(verify));
  server.tool({name: 'whoami', description: 'Answer the caller.', schema: z.object({})}, async (_args, ctx) => ({
    content: [{type: 'text', text: (await callerOf(ctx))?.sub ?? 'none'}],
  }));
  return server;
}

describe('the sandbox-only demo caller', () => {
  it('makes each MCP session its own buyer and a call with no session the shared guest, with no token', async () => {
    const authenticate = requestAuthenticator(SANDBOX, null);
    expect(await authenticate(call({'mcp-session-id': SESSION}))).toEqual({sub: `demo:${SESSION}`});
    expect(await authenticate(call({}, SESSION))).toEqual({sub: `demo:${SESSION}`});
    expect(await authenticate(call())).toEqual({sub: 'demo:guest'});
    expect(await authenticate(call({authorization: 'Bearer anything_at_all_value'}))).toEqual({sub: 'demo:guest'});
  });

  it('refuses a session id that is too short, too long or not URL-safe', async () => {
    const authenticate = sandboxOnlyDemoCaller(SANDBOX);
    for (const bad of ['buyer', 'x'.repeat(129), 'session id with spaces!']) {
      expect(await authenticate(call({'mcp-session-id': bad}))).toBeNull();
    }
  });

  it('makes Authorization: Bearer <DEMO_TOKEN> the stable buyer in every session, and refuses any other bearer', async () => {
    const authenticate = requestAuthenticator({...SANDBOX, demoToken: DEMO_TOKEN}, null);
    expect(await authenticate(call({authorization: `Bearer ${DEMO_TOKEN}`, 'mcp-session-id': SESSION}))).toEqual({sub: 'demo:buyer'});
    expect(await authenticate(call({authorization: `Bearer ${DEMO_TOKEN}`}))).toEqual({sub: 'demo:buyer'});
    expect(await authenticate(call({authorization: 'Bearer demo_wrong_token_value'}))).toBeNull();
    expect(await authenticate(call({authorization: `Bearer ${DEMO_TOKEN}x`}))).toBeNull();
    expect(await authenticate(call({'mcp-session-id': SESSION}))).toEqual({sub: `demo:${SESSION}`});
  });

  it('refuses to start with a DEMO_TOKEN shorter than 16 characters', () => {
    expect(startupError(() => requestAuthenticator({...SANDBOX, demoToken: 'short'}, null))).toMatch(/at least 16 characters/);
  });

  it('refuses to start with a key that is not a sandbox key, and never echoes the secret or the token', () => {
    for (const clientSecret of [LIVE.clientSecret, 'unprefixed_secret_value']) {
      for (const config of [{clientSecret}, {clientSecret, demoToken: DEMO_TOKEN}]) {
        const message = startupError(() => requestAuthenticator(config, null));
        expect(message).toMatch(/sandbox-only.*callerFromVerifiedToken/s);
        expect(message).not.toContain('secret_value');
        expect(message).not.toContain(DEMO_TOKEN);
      }
    }
  });

  it('uses callerFromVerifiedToken when it is set, never a session identity, and refuses a leftover DEMO_TOKEN with a live key', async () => {
    const seen: string[] = [];
    const verify = async (token: string) => {
      seen.push(token);
      return token === 'real_token' ? {sub: 'usr_real'} : null;
    };
    const live = requestAuthenticator(LIVE, verify);
    expect(await live(call({authorization: 'Bearer real_token'}))).toEqual({sub: 'usr_real'});
    expect(await live(call({authorization: `Bearer ${DEMO_TOKEN}`}))).toBeNull();
    expect(await live(call({'mcp-session-id': SESSION}, SESSION))).toBeNull();
    expect(await live(call())).toBeNull();
    expect(seen).toEqual(['real_token', DEMO_TOKEN]);
    expect(startupError(() => requestAuthenticator({...LIVE, demoToken: DEMO_TOKEN}, verify))).toMatch(/sandbox-only/);
  });
});

describe('the request of a tool call context', () => {
  it('reads mcp-use 2.x ctx.request.raw and its deprecated ctx.req.raw', () => {
    const raw = request({'mcp-session-id': SESSION});
    expect(callerRequestOf({request: {raw}})).toEqual({request: raw});
    expect(callerRequestOf({req: {raw}})).toEqual({request: raw});
  });

  it('reads ctx.http.req and ctx.sessionId of the official MCP SDK', () => {
    const raw = request();
    expect(callerRequestOf({http: {req: raw}, sessionId: SESSION})).toEqual({request: raw, sessionId: SESSION});
    expect(callerRequestOf({http: {req: raw}, sessionId: ''})).toEqual({request: raw});
  });

  it('answers null without an HTTP request, and the resolver answers no caller', async () => {
    expect(callerRequestOf(undefined)).toBeNull();
    expect(callerRequestOf({sessionId: SESSION})).toBeNull();
    expect(await callerResolver(requestAuthenticator(SANDBOX, null))({})).toBeNull();
  });
});

describe('a demo session on a real MCP server', () => {
  it('mcp-use 2.x: gives a 2025-era client a session at initialize, and that session is its own buyer', async () => {
    const server = mcpUseServer(null);
    const init = await server.fetch(post(initialize));
    expect(init.status).toBe(200);
    const session = init.headers.get('mcp-session-id');
    expect(session).toMatch(/^[0-9a-f-]{36}$/);

    const headers = {'mcp-session-id': session!, 'mcp-protocol-version': '2025-06-18'};
    const again = await server.fetch(post(whoami, headers));
    expect(again.headers.get('mcp-session-id')).toBeNull();
    expect(await subOf(again)).toBe(`demo:${session}`);
    expect(await subOf(await server.fetch(post(whoami, {'mcp-protocol-version': '2025-06-18'})))).toBe('demo:guest');
    expect((await server.fetch(post(initialize))).headers.get('mcp-session-id')).not.toBe(session);
  });

  it('mcp-use 2.x: issues no session when callerFromVerifiedToken is set', async () => {
    const server = mcpUseServer(async (token) => (token === 'real_token' ? {sub: 'usr_real'} : null));
    expect((await server.fetch(post(initialize))).headers.get('mcp-session-id')).toBeNull();
    expect(await subOf(await server.fetch(post(whoami, {authorization: 'Bearer real_token', 'mcp-protocol-version': '2025-06-18'})))).toBe('usr_real');
  });

  it('official MCP SDK: a sessionful transport passes ctx.sessionId, and that session is its own buyer', async () => {
    const callerOf = callerResolver(requestAuthenticator(SANDBOX, null));
    const mcp = new McpServer({name: 'caller-test', version: '0.1.0'});
    mcp.registerTool('whoami', {inputSchema: z.object({})}, async (_args, ctx) => ({
      content: [{type: 'text', text: (await callerOf(ctx))?.sub ?? 'none'}],
    }));
    const transport = new WebStandardStreamableHTTPServerTransport({sessionIdGenerator: () => randomUUID()});
    await mcp.connect(transport);

    const init = await transport.handleRequest(post(initialize));
    const session = init.headers.get('mcp-session-id')!;
    expect(session).toMatch(/^[0-9a-f-]{36}$/);
    await transport.handleRequest(post({jsonrpc: '2.0', method: 'notifications/initialized'}, {'mcp-session-id': session, 'mcp-protocol-version': '2025-06-18'}));
    const res = await transport.handleRequest(post(whoami, {'mcp-session-id': session, 'mcp-protocol-version': '2025-06-18'}));
    expect(await subOf(res)).toBe(`demo:${session}`);
    await mcp.close();
  });
});
