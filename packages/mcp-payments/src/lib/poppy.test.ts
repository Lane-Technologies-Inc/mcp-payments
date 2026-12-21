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
});
