import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {authenticateRequest, callerFromVerifiedToken} from './caller.js';

const request = (authorization?: string) =>
  new Request('http://localhost:3000/mcp', authorization ? {headers: {authorization}} : {});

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

  it('resolves the caller of the server through authenticateRequest only', () => {
    const server = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
    expect(server).toContain("from './caller.js'");
    expect(server).not.toMatch(/clientId:\s*token|user_123/);
  });
});
