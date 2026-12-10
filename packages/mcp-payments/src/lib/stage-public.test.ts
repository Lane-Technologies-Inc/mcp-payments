import {readdirSync, readFileSync} from 'node:fs';
import {join, relative} from 'node:path';
import {describe, expect, it} from 'vitest';

const root = join(__dirname, '../..');
const srcDir = join(root, 'src');
const REGISTRY = 'src/providers.json';
const MERCHANT_PATHS = 'src/definitions.ts';

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(full));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.fixture.ts')) {
      out.push(relative(srcDir, full).replace(/\\/g, '/'));
    }
  }
  return out.sort();
}

describe('published package hygiene', () => {
  const files = walkTs(srcDir);

  it('carries no internal, staging, or AWS-zone hostnames', () => {
    const offenders: string[] = [];
    for (const f of files) {
      for (const [i, line] of readFileSync(join(srcDir, f), 'utf8').split('\n').entries()) {
        const bad = /https?:\/\/[a-z0-9.-]*(aws\.getonlane\.com|lanedemo\.com|-staging\.|-dev-|-agents\.)/.exec(line);
        if (bad) offenders.push(`${f}:${i + 1} ${bad[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('names every Lane host and route in src/providers.json, the one registry file, and only public production hosts there', () => {
    const scanned = walkAll(srcDir).filter((f) => f !== REGISTRY && !f.endsWith('.test.ts') && !f.startsWith('src/gen/opentelemetry/'));
    const offenders: string[] = [];
    for (const f of scanned) {
      for (const [i, line] of readFileSync(join(root, f), 'utf8').split('\n').entries()) {
        const bad = /(?<!mcp_payments\/[a-z]+|\.\.\/[a-z]+|opentelemetry\/proto\/[a-z]+)\/v1\/(?!logs`)|getonlane\.com/.exec(line) ?? (f === MERCHANT_PATHS ? null : /\/\.well-known\//.exec(line));
        if (bad) offenders.push(`${f}:${i + 1} ${bad[0]}`);
      }
    }
    expect(offenders).toEqual([]);
    const registry = readFileSync(join(root, REGISTRY), 'utf8');
    expect(registry).not.toMatch(/console\.getonlane\.com|sandbox|staging|aws\.getonlane\.com|-dev-|orgKey|announceSecret|LANE_ORG_KEY/);
    expect([...registry.matchAll(/https:\/\/([a-z.-]+)/g)].map((m) => m[1]).every((host) => host!.endsWith('.getonlane.com'))).toBe(true);
  });
});

function walkAll(dir: string): string[] {
  return readdirSync(dir, {withFileTypes: true})
    .flatMap((entry) => (entry.isDirectory() ? walkAll(join(dir, entry.name)) : [join(dir, entry.name)]))
    .map((full) => relative(root, full).replace(/\\/g, '/'))
    .sort();
}
