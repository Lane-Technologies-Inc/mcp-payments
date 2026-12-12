import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {authenticateRequest, callerFromVerifiedToken} from './caller.js';
import {readTemplateConfig} from './config.js';

const request = (authorization?: string) =>
  new Request('https://mcp.example.com/mcp', authorization ? {headers: {authorization}} : {});

describe('the mcp-use starter template', () => {
  it('answers no caller for a request without a bearer token', async () => {
    expect(await authenticateRequest(request())).toBeNull();
    expect(await authenticateRequest(request('Basic abc'))).toBeNull();
  });

  it('refuses every bearer token until the merchant implements callerFromVerifiedToken, and never echoes the token', async () => {
    const err = await authenticateRequest(request('Bearer tok_secret_value')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/callerFromVerifiedToken/);
    expect((err as Error).message).not.toContain('tok_secret_value');
    await expect(callerFromVerifiedToken('tok_secret_value')).rejects.toThrow(/not implemented/);
  });

  it('resolves the caller through authenticateRequest and validates required setup through readTemplateConfig', () => {
    const server = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
    expect(server).toContain("from './caller.js'");
    expect(server).toContain("from './config.js'");
    expect(server).toContain('readTemplateConfig()');
    expect(server).toContain("{headers: {'x-lane-client-id': LANE_CLIENT_ID}}");
    expect(server).not.toMatch(/localhost/);
    expect(server).not.toMatch(/clientResource:\s*token|user_123/);
  });

  it('fails fast at startup when LANE_API_KEY is missing or RESOURCE uses an unsafe URL', () => {
    expect(() => readTemplateConfig({})).toThrow(/Missing LANE_API_KEY/);
    expect(() =>
      readTemplateConfig({LANE_API_KEY: 'lane_org_sk_test_123', RESOURCE: 'http://mcp.example.com/mcp'}),
    ).toThrow(/https, or http on localhost/);
    expect(() =>
      readTemplateConfig({LANE_API_KEY: 'lane_org_sk_test_123', RESOURCE: 'not-a-url'}),
    ).toThrow(/Invalid RESOURCE URL/);
    expect(() =>
      readTemplateConfig({LANE_API_KEY: 'lane_org_sk_test_123', PORT: '99999'}),
    ).toThrow(/Invalid PORT/);
    expect(() =>
      readTemplateConfig({LANE_API_KEY: 'lane_org_sk_test_123', LANE_CLIENT_ID: 'bad#id'}),
    ).toThrow(/Invalid LANE_CLIENT_ID/);
  });

  it('defaults RESOURCE to localhost for local dev and accepts LANE_CLIENT_ID and any HTTPS RESOURCE URL', () => {
    const local = readTemplateConfig({LANE_API_KEY: 'lane_org_sk_test_123'});
    expect(local.port).toBe(3000);
    expect(local.clientId).toBeUndefined();
    expect(local.resource.href).toBe('http://localhost:3000/mcp');

    const customPort = readTemplateConfig({LANE_API_KEY: 'lane_org_sk_test_123', PORT: '4000'});
    expect(customPort.port).toBe(4000);
    expect(customPort.resource.href).toBe('http://localhost:4000/mcp');

    const prod = readTemplateConfig({
      LANE_API_KEY: 'lane_org_sk_live_123',
      LANE_CLIENT_ID: 'mcpc_0123456789abcdef0123456789abcdef',
      RESOURCE: 'https://mcp.example.com/mcp',
      PORT: '4000',
    });
    expect(prod.apiKey).toBe('lane_org_sk_live_123');
    expect(prod.clientId).toBe('mcpc_0123456789abcdef0123456789abcdef');
    expect(prod.resource.href).toBe('https://mcp.example.com/mcp');
    expect(prod.port).toBe(4000);
  });
});
