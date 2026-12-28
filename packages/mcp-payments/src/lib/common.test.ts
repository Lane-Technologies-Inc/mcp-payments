import {describe, expect, it} from 'vitest';
import {assertLaneUrl, isPrivateOrLocalHost} from './common.js';

describe('assertLaneUrl', () => {
  it('accepts canonical https URLs with paths and http localhost URLs', () => {
    expect(assertLaneUrl('resource', new URL('https://shop.example/mcp/v1')).href).toBe('https://shop.example/mcp/v1');
    expect(assertLaneUrl('resource', new URL('http://localhost:3000/mcp')).href).toBe('http://localhost:3000/mcp');
    expect(assertLaneUrl('resource', new URL('http://127.0.0.1:4200/mcp')).href).toBe('http://127.0.0.1:4200/mcp');
  });

  it('rejects embedded credentials without echoing them, queries, fragments, non-URLs, and plain http', () => {
    expect(() => assertLaneUrl('resource', 'https://shop.example/mcp' as unknown as URL)).toThrow(TypeError);
    expect(() => assertLaneUrl('resource', new URL('http://shop.example/mcp'))).toThrow(TypeError);
    expect(() => assertLaneUrl('resource', new URL('https://shop.example/mcp?a=1'))).toThrow(/query/);
    expect(() => assertLaneUrl('resource', new URL('https://shop.example/mcp#frag'))).toThrow(/fragment/);
    let caught: unknown;
    try {
      assertLaneUrl('resource', new URL('https://alice:top-secret-pw@shop.example/mcp'));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TypeError);
    expect((caught as Error).message).toMatch(/credentials/);
    expect((caught as Error).message).not.toContain('top-secret-pw');
  });
});

describe('isPrivateOrLocalHost', () => {
  it('detects private, loopback, link-local, metadata, and IPv4-mapped IPv6 hosts', () => {
    for (const host of [
      'localhost',
      'a.localhost',
      'printer.local',
      'svc.internal',
      '127.0.0.1',
      '0.0.0.0',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.10',
      '169.254.169.254',
      '100.64.0.1',
      '[::1]',
      '[::]',
      '[fe80::1]',
      '[fc00::1]',
      '[fd12:3456::1]',
      '[::ffff:127.0.0.1]',
      '[::ffff:7f00:1]',
      '[::ffff:a9fe:a9fe]',
      '[64:ff9b::10.0.0.1]',
    ]) {
      expect(isPrivateOrLocalHost(host), host).toBe(true);
    }
    for (const host of ['shop.example', 'pay.getonlane.com', '93.184.216.34', '[2606:2800:220:1:248:1893:25c8:1946]']) {
      expect(isPrivateOrLocalHost(host), host).toBe(false);
    }
  });
});
