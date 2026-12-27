import {describe, expect, it} from 'vitest';
import {POPPY_PATH} from '../definitions.js';
import {poppyManifest} from './poppy.js';

describe('poppyManifest', () => {
  it('lists the MCP resource under the domain that serves the file', () => {
    expect(poppyManifest({resource: new URL('https://Shop.Example/mcp'), name: ' Shop ', description: ' Buy reports. '})).toEqual({
      protocol_version: '1.0',
      organization: {name: 'Shop', domain: 'shop.example'},
      apis: [{type: 'mcp', url: 'https://shop.example/mcp', description: 'Buy reports.'}],
    });
  });

  it('serves at the well-known path', () => {
    expect(POPPY_PATH).toBe('/.well-known/poppy.json');
  });

  it('refuses a resource that is not https', () => {
    expect(() => poppyManifest({resource: new URL('http://shop.example/mcp'), name: 'Shop', description: 'Buy reports.'})).toThrow(TypeError);
  });

  it('refuses localhost, which Poppy does not accept as a domain', () => {
    expect(() => poppyManifest({resource: new URL('https://localhost:8787/mcp'), name: 'Shop', description: 'Buy reports.'})).toThrow(TypeError);
  });

  it('refuses a blank name', () => {
    expect(() => poppyManifest({resource: new URL('https://shop.example/mcp'), name: '  ', description: 'Buy reports.'})).toThrow(TypeError);
  });

  it('refuses a blank description, which Poppy 1.0 requires on each API', () => {
    expect(() => poppyManifest({resource: new URL('https://shop.example/mcp'), name: 'Shop', description: ''})).toThrow(TypeError);
  });

  it.each([
    'https://localhost/mcp',
    'https://sub.localhost/mcp',
    'https://127.0.0.1/mcp',
    'https://[::1]/mcp',
    'https://10.0.0.1/mcp',
    'https://172.16.0.1/mcp',
    'https://192.168.1.1/mcp',
    'https://169.254.169.254/latest/meta-data',
    'https://100.64.0.1/mcp',
    'https://[fe80::1]/mcp',
    'https://[fc00::1]/mcp',
    'https://[::ffff:127.0.0.1]/mcp',
    'https://[::ffff:169.254.169.254]/mcp',
    'https://93.184.216.34/mcp',
    'https://intranet/mcp',
    'https://user:pass@shop.example/mcp',
    'https://user:pass@127.0.0.1/mcp',
    'https://shop.example/mcp?token=secret',
    'https://shop.example/mcp#frag',
  ])('refuses non-public, IP-literal, credentialed, or non-canonical resource %s', (raw) => {
    expect(() => poppyManifest({resource: new URL(raw), name: 'Shop', description: 'Buy reports.'})).toThrow(TypeError);
  });
});
