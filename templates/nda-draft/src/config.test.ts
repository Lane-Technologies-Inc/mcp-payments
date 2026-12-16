import {describe, expect, it} from 'vitest';
import {readTemplateConfig} from './config.js';

describe('the startup configuration', () => {
  it('fails fast at startup when LANE_CLIENT_ID or LANE_CLIENT_SECRET is missing or RESOURCE uses an unsafe URL', () => {
    expect(() => readTemplateConfig({})).toThrow(/Missing LANE_CLIENT_ID/);
    expect(() => readTemplateConfig({LANE_CLIENT_ID: 'mcpc_123'})).toThrow(/Missing LANE_CLIENT_SECRET/);
    expect(() =>
      readTemplateConfig({
        LANE_CLIENT_ID: 'mcpc_123',
        LANE_CLIENT_SECRET: 'mcps_test_123',
        RESOURCE: 'http://mcp.example.com/mcp',
      }),
    ).toThrow(/https, or http on localhost/);
    expect(() =>
      readTemplateConfig({
        LANE_CLIENT_ID: 'mcpc_123',
        LANE_CLIENT_SECRET: 'mcps_test_123',
        RESOURCE: 'not-a-url',
      }),
    ).toThrow(/Invalid RESOURCE URL/);
    expect(() =>
      readTemplateConfig({
        LANE_CLIENT_ID: 'mcpc_123',
        LANE_CLIENT_SECRET: 'mcps_test_123',
        PORT: '99999',
      }),
    ).toThrow(/Invalid PORT/);
    expect(() =>
      readTemplateConfig({
        LANE_CLIENT_ID: 'bad#id',
        LANE_CLIENT_SECRET: 'mcps_test_123',
      }),
    ).toThrow(/Invalid LANE_CLIENT_ID/);
  });

  it('defaults RESOURCE to localhost for local dev and accepts LANE_CLIENT_ID, LANE_CLIENT_SECRET, and any HTTPS RESOURCE URL', () => {
    const local = readTemplateConfig({
      LANE_CLIENT_ID: 'mcpc_local_123',
      LANE_CLIENT_SECRET: 'mcps_test_123',
    });
    expect(local.port).toBe(3000);
    expect(local.clientId).toBe('mcpc_local_123');
    expect(local.clientSecret).toBe('mcps_test_123');
    expect(local.resource.href).toBe('http://localhost:3000/mcp');
    expect(local.demoToken).toBeUndefined();
    expect(readTemplateConfig({LANE_CLIENT_ID: 'mcpc_local_123', LANE_CLIENT_SECRET: 'mcps_test_123', DEMO_TOKEN: ' demo_0123456789abcdef '}).demoToken).toBe(
      'demo_0123456789abcdef',
    );

    const customPort = readTemplateConfig({
      LANE_CLIENT_ID: 'mcpc_local_123',
      LANE_CLIENT_SECRET: 'mcps_test_123',
      PORT: '4000',
    });
    expect(customPort.port).toBe(4000);
    expect(customPort.resource.href).toBe('http://localhost:4000/mcp');

    const prod = readTemplateConfig({
      LANE_CLIENT_ID: 'mcpc_0123456789abcdef0123456789abcdef',
      LANE_CLIENT_SECRET: 'mcps_live_123',
      RESOURCE: 'https://mcp.example.com/mcp',
      PORT: '4000',
    });
    expect(prod.clientId).toBe('mcpc_0123456789abcdef0123456789abcdef');
    expect(prod.clientSecret).toBe('mcps_live_123');
    expect(prod.resource.href).toBe('https://mcp.example.com/mcp');
    expect(prod.port).toBe(4000);
  });

  it('binds every interface for a public RESOURCE or a set HOST, and the loopback default otherwise', () => {
    const base = {LANE_CLIENT_ID: 'mcpc_123', LANE_CLIENT_SECRET: 'mcps_test_123'};
    expect(readTemplateConfig(base).host).toBeUndefined();
    expect(readTemplateConfig({...base, RESOURCE: 'https://nda.example.com/mcp'}).host).toBe('0.0.0.0');
    expect(readTemplateConfig({...base, HOST: ' 127.0.0.1 ', RESOURCE: 'https://nda.example.com/mcp'}).host).toBe('127.0.0.1');
    expect(readTemplateConfig({...base, HOST: '0.0.0.0'}).host).toBe('0.0.0.0');
  });
});
