import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {doctor} from './doctor.js';

const registration = `import {free} from './free.js';
throw Error("Never execute merchant code");
server.registerTool('list_templates', {}, free);
server.registerTool('report', {}, build);`;
const gated = registration.replace('{}, build', "{}, lane.paidTool({name:'report',price:500},build)");
const verify = ['--verify', '.lane-plan.json'];
const save = ['--paid', 'report=fixed:500', '--save', '.lane-plan.json'];

function run(...args: string[]) {
  const output = vi.fn();
  const code = process.exitCode;
  process.exitCode = 0;
  doctor(args, output);
  const result = JSON.parse(output.mock.calls[0]?.[0]);
  expect(Number(process.exitCode)).toBe(result.ok ? 0 : 1);
  process.exitCode = code;
  return result;
}

describe('doctor', () => {
  let root: string;
  let previous: string;

  beforeEach(() => {
    previous = process.cwd();
    root = mkdtempSync(join(tmpdir(), 'payments-doctor-'));
    process.chdir(root);
    vi.stubEnv('LANE_CLIENT_ID', undefined);
    vi.stubEnv('LANE_CLIENT_SECRET', undefined);
    vi.stubEnv('LANE_WEBHOOK_SECRET', undefined);
    writeFileSync('.env.local', 'LANE_CLIENT_ID=mcpc_123\nLANE_CLIENT_SECRET=mcps_test_neverprint\n');
    writeFileSync('free.ts', "export function free() { return 'hello'; }");
    writeFileSync('server.ts', registration);
  });
  afterEach(() => {
    process.chdir(previous);
    rmSync(root, {recursive: true, force: true});
    vi.unstubAllEnvs();
  });

  it.each([
    ['mcp-use', '@clerk/nextjs', 'mcp-use', 'clerk'],
    ['@modelcontextprotocol/sdk', '@auth0/nextjs-auth0', 'typescript-sdk', 'auth0'],
    ['@modelcontextprotocol/server', '@workos-inc/authkit-nextjs', 'typescript-sdk-v2', 'workos'],
    ['mcp-handler', '@supabase/ssr', 'mcp-handler', 'supabase'],
    ['agents', 'next-auth', 'cloudflare-agents', 'nextauth'],
    ['agents/mcp', 'jose', 'cloudflare-agents', 'custom-jwt'],
    ['mcp-use/server', 'zod', 'mcp-use', 'guest'],
  ])('selects recipes for %s and %s', (frameworkPkg, authPkg, framework, auth) => {
    writeFileSync('package.json', JSON.stringify({dependencies: {[frameworkPkg]: '*', [authPkg]: '*'}}));
    const result = run();
    expect(result).toMatchObject({ok: true, framework, auth, envFile: '.env.local'});
    expect(result.tools).toMatchObject([{name: 'list_templates', candidate: false}, {name: 'report', candidate: true}]);
    expect(result.recipes[`recipes/framework/${framework}.ts`]).toContain('export function');
    expect(result.recipes[`recipes/auth/${auth}.ts`]).toContain('export function');
  });

  it.each([
    ["app.post('/mcp', requireBearerAuth({verifier}), handle);", 'mcp-auth-info'],
    ['const lane = createLanePayments({resolveCaller: ctx => ({sub: ctx.authInfo.extra.sub})});', 'mcp-auth-info'],
    ['const lane = createLanePayments({resolveCaller: ctx => ({sub: ctx.http?.authInfo?.extra?.sub})});', 'mcp-auth-info'],
    ["app.post('/mcp', auth.requireBearerAuth({verifier}), handle);", 'mcp-auth-info'],
    ['export const POST = withMcpAuth(handler, verifyToken, {required: true});', 'mcp-auth-info'],
    ['const lane = createLanePayments({resolveCaller: ({authInfo}) => ({sub: authInfo.extra.sub})});', 'mcp-auth-info'],
    ['const lane = createLanePayments({resolveCaller: ({http: {authInfo: who}}) => ({sub: who.extra.sub})});', 'mcp-auth-info'],
    ["const authInfo = 'unused'; // requireBearerAuth()", 'guest'],
  ])('reports the sign-in that the server wires itself: %s', (source, auth) => {
    writeFileSync('server.ts', registration + '\n' + source);
    const result = run();
    expect(result.auth).toBe(auth);
    expect(Object.keys(result.recipes)).toContain(`recipes/auth/${auth}.ts`);
  });

  it('keeps a named auth library ahead of the generic sign-in recipe', () => {
    writeFileSync('package.json', JSON.stringify({dependencies: {'@clerk/nextjs': '*'}}));
    writeFileSync('server.ts', registration + "\napp.post('/mcp', requireBearerAuth({verifier}), handle);");
    expect(run().auth).toBe('clerk');
  });

  it('keeps checkout candidates when shipping is free and preserves tools marked free', () => {
    writeFileSync('server.ts', `
      server.registerTool('buy_product', {description:'Buy the chosen variant at its catalog price. Sandbox with free shipping.'}, buy);
      server.registerTool('preview_order', {description:'Preview order totals for free'}, preview);
      const description = 'Free delivery on orders over $30';
      mcp.tool({name:'place_order', description}, buy);
      server.registerTool('estimate', {description:'Free tool with free shipping'}, preview);`);
    expect(run().plan).toMatchObject([
      {name: 'buy_product', action: 'confirm'},
      {name: 'preview_order', action: 'preserve'},
      {name: 'place_order', action: 'confirm'},
      {name: 'estimate', action: 'preserve'},
    ]);
  });

  it('asks for a runtime check of generated catalogs without executing source or certifying the result', () => {
    run(...save);
    const definitions = `
      const catalog: Product[] = readCatalog();
      const entries = catalog.flatMap(p => p.variants.map(v => defineLineItem({id: v.id, title: p.title})));
    `;
    for (const items of ['entries', 'catalog.flatMap(p => p.variants)', 'catalog.map(p => ({id: p.id, title: p.title}))']) {
      writeFileSync('server.ts', gated + definitions + 'await lane.lineItems.sync(' + items + ');');
      const result = run(...verify);
      expect(result.ok).toBe(true);
      expect(result.checks).not.toContainEqual(expect.objectContaining({name: 'lineItems.sync'}));
      expect(result.warnings).toContainEqual({name: 'lineItems.sync', message: expect.stringMatching(/runtime.*sandbox/i)});
    }
    writeFileSync('server.ts', gated + "await lane.lineItems.sync([{id:'a',title:'A'}]);");
    const result = run(...verify);
    expect(result.checks).toContainEqual({name: 'lineItems.sync', ok: true});
    expect(result.warnings).toBeUndefined();
  });

  it('does not let generated catalogs hide invalid items or destructive sync modes', () => {
    run(...save);
    for (const args of [
      '[]', '{}', 'null', 'undefined', '[undefined]', "['bad']", "[{id:'',title:'A'}]", "[{id:'a'}]",
      "[{id:'a',title:null}]", "[{id:'a',title:'A'}, {id:'a',title:'B'}]", '[].flatMap(variants)',
      "catalog.flatMap(variants), {mode:'replace'}", 'catalog.map(item), {mode}', "[{id:'a',title:'A'}], {mode:'replace'}",
    ]) {
      writeFileSync('server.ts', gated + `
        const mode = 'replace';
        lane.lineItems.sync(catalog.map(item));
        lane.lineItems.sync(${args});
        lane.lineItems.sync([{id:'a', title:'A'}]);`);
      const result = run(...verify);
      expect(result.ok, args).toBe(false);
      expect(result.checks).toContainEqual({name: 'lineItems.sync', ok: false, fix: expect.any(String)});
    }
  });

  it('catches a no-argument MCP registration that would lose its approval metadata', () => {
    writeFileSync('package.json', JSON.stringify({dependencies: {'@modelcontextprotocol/server': '*'}}));
    run(...save);
    writeFileSync('server.ts', gated);
    expect(run(...verify).checks).toContainEqual({name: 'report.inputSchema', ok: false, fix: expect.stringContaining('inputSchema: {}')});
    writeFileSync('server.ts', gated.replace('{}, lane.paidTool', '{inputSchema: {}}, lane.paidTool'));
    expect(run(...verify).ok).toBe(true);
  });

  it('saves a secret-free plan and checks the actual handler across modules', () => {
    const result = run(...save);
    expect(result.plan).toMatchObject([{action: 'preserve'}, {action: 'gate', pattern: 'fixed', cents: 500}]);
    expect(JSON.stringify(result) + readFileSync('.lane-plan.json', 'utf8')).not.toContain('neverprint');
    expect(run(...save).ok).toBe(false);
    writeFileSync('server.ts', gated);
    expect(run(...verify).ok).toBe(true);
    writeFileSync('free.ts', "export function free() { return 'changed'; }");
    expect(run(...verify).checks).toContainEqual({name: 'list_templates.unchanged', ok: false, fix: expect.any(String)});
  });

  it('rejects a dead wrapper, bad credential prefixes and catalog replacement without exposing values', () => {
    run(...save);
    writeFileSync('server.ts', registration + "\nconst unused = lane.paidTool({name:'report',price:500}, build);\nlane.lineItems.sync([], {mode:'replace'});");
    vi.stubEnv('LANE_CLIENT_ID', 'bad-id');
    vi.stubEnv('LANE_CLIENT_SECRET', 'wrong-secret');
    const result = run(...verify);
    expect(JSON.stringify(result)).not.toMatch(/wrong-secret|bad-id/);
    const failed = result.checks.filter((check: {ok: boolean}) => !check.ok);
    expect(failed.map((check: {name: string}) => check.name)).toEqual(['LANE_CLIENT_ID', 'LANE_CLIENT_SECRET', 'lineItems.sync', 'report.gate', 'report.line']);
    expect(failed.every((check: {fix: string}) => check.fix.length > 0)).toBe(true);
  });

  it('rejects a different price or invalid inline item', () => {
    run(...save);
    for (const source of [gated.replace('500', '501'), gated.replace('500', "500,item:{id:'',title:''}")]) {
      writeFileSync('server.ts', source);
      expect(run(...verify).checks).toContainEqual({name: 'report.line', ok: false, fix: expect.any(String)});
    }
  });

  it('checks metered prices and reads object registrations', () => {
    writeFileSync('server.ts', "const conf = {name:'report'}; mcp.tool(conf, build);");
    expect(run('--paid', 'report=metered:25', '--save', '.lane-plan.json').ok).toBe(true);
    writeFileSync('server.ts', `const conf = {name:'report'};
      const paid = lane.paidTool({name:conf.name,price:price.metered('25 cents',{unit:'call',unitPriceCents:25}),unitsPerCall:1}, build);
      mcp.tool(conf, paid);`);
    expect(run(...verify).ok).toBe(true);
  });

  it('requires awaited checkout before fulfillment in a quote handler', () => {
    run('--paid', 'report=quote:500', '--save', '.lane-plan.json');
    const source = registration.replace('{}, build', `{}, lane.tool({name:'report'}, async (args, ctx) => {
      const q = ctx.quote('one');
      await q.freeze({price:500,item:{id:'report',title:'Report'}});
      await q.checkout();
      return build(args);
    })`);
    writeFileSync('server.ts', source);
    expect(run(...verify).ok).toBe(true);
    writeFileSync('server.ts', source.replace('await q.checkout()', 'q.checkout()'));
    expect(run(...verify).ok).toBe(false);
  });

  it('matches a cart price to an added quote line and checks catalog definitions', () => {
    run('--paid', 'report=cart:500', '--save', '.lane-plan.json');
    const source = registration.replace('{}, build', `{}, lane.tool({name:'report'}, async (args, ctx) => {
      const quote = ctx.quote('one');
      await quote.freeze({tool:'report',args});
      await quote.checkout({autoClose:true});
      return build(args);
    })`) + `
      const item = defineLineItem({id:'report', title:'Report'});
      await lane.lineItems.sync([item]);
      server.registerTool('add', {}, async () => quote.add({item, price:500}));`;
    writeFileSync('server.ts', source);
    expect(run(...verify).ok).toBe(true);
    writeFileSync('server.ts', source.replace('500', '501'));
    expect(run(...verify).ok).toBe(false);
  });

  it('fails safely on missing tools, ambiguous names or malformed input', () => {
    for (const args of [['--paid', 'missing=fixed'], ['--paid', 'report=fixed:0'], ['--verify','missing.json'], ['--bad']]) {
      expect(run(...args)).toMatchObject({ok: false, checks: [{fix: expect.any(String)}]});
    }
    writeFileSync('server.ts', registration + registration);
    expect(run(...save).ok).toBe(false);
    writeFileSync('server.ts', '// server.registerTool("example", {}, handler)');
    expect(run().ok).toBe(false);
  });
});

it('passes retry metadata through mcp-use without mixing concurrent calls', async () => {
  const {MCPServer} = await import('mcp-use');
  const {register} = await import('../recipes/framework/mcp-use.js');
  const server = new MCPServer({name: 'test', version: '1.0.0'});
  register(server, async (_, ctx) => {
    const extra = ctx as {_meta: Record<string, string>};
    return {content: [{type: 'text', text: extra._meta['lane/guestRef']!}], _meta: {'lane/try': {checkout_id: 'chk_test'}}};
  });
  await Promise.all(['first', 'second'].map(async ref => {
    const response = await server.fetch(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {'mcp-protocol-version': '2025-06-18', accept: 'application/json, text/event-stream', 'content-type': 'application/json'},
      body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'report', arguments: {topic: 'test'}, _meta: {'lane/guestRef': ref}}}),
    }));
    const text = await response.text();
    expect(text).toContain(ref);
    expect(text).toContain('chk_test');
  }));
});
