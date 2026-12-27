import {readdirSync, readFileSync} from 'node:fs';
import {join, relative} from 'node:path';
import ts from 'typescript';
import {describe, expect, it} from 'vitest';
import * as definitions from './definitions.js';
import * as root from './index.js';
import * as protoLib from './lib/proto.js';
import {canonicalJson} from './lib/json.js';

const srcDir = join(__dirname, '.');
const vectors = JSON.parse(readFileSync(join(__dirname, '../fixtures/proof-hash.fixture.json'), 'utf8')) as {
  json: Array<{name: string; value: Record<string, root.JsonValue> | root.JsonValue[]; canonical: string; proofHash: string}>;
  text: Array<{value: string; proofHash: string}>;
  bytes: Array<{hex: string; proofHash: string}>;
  rejected: Array<Record<string, root.JsonValue> | root.JsonValue[]>;
};
const defs = definitions as Record<string, unknown>;
const protoDefs = protoLib as Record<string, unknown>;

const PROTO_ENUMS = ['AttributionStatus', 'BuyerCheckoutStatus', 'CheckoutSessionStatus', 'CheckoutState', 'DisputeEvidenceStatus', 'SubscriptionStatus'] as const;
const DEFINED_ENUMS = ['HandoffStatus', 'PaymentReceiptStatusValue', 'RecordStatus'] as const;
const clientEnum = (name: string): object =>
  (PROTO_ENUMS as readonly string[]).includes(name) ? (protoDefs[name] as object) : (defs[name] as object);

function walk(dir: string): string[] {
  return readdirSync(dir, {withFileTypes: true}).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

function enumNames(file: string): string[] {
  const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  return sf.statements.filter(ts.isEnumDeclaration).map((s) => s.name.text);
}

describe('status constants', () => {
  it('declares no TypeScript enum in non-generated src/', () => {
    const generated = join(srcDir, 'gen');
    const files = walk(srcDir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.startsWith(generated));
    const withEnums = files.filter((f) => enumNames(f).length > 0);
    expect(withEnums.map((f) => relative(srcDir, f))).toEqual([]);
  });

  it('declares no const enum', () => {
    expect(readFileSync(join(srcDir, 'definitions.ts'), 'utf8')).not.toMatch(/const\s+enum/);
  });

  it('omits status constant objects from the root export so plain strings typecheck directly', () => {
    for (const name of [...PROTO_ENUMS, ...DEFINED_ENUMS]) {
      expect((root as Record<string, unknown>)[name], name).toBeUndefined();
      expect(clientEnum(name), name).toBeDefined();
    }
  });
});

describe('the proof hash vectors', () => {
  it.each(vectors.json.map((v) => [v.name, v] as const))('writes %s as its RFC 8785 text and hashes that text', async (_, v) => {
    expect(canonicalJson(v.value)).toBe(v.canonical);
    expect(await root.computeProofHash(v.value)).toBe(v.proofHash);
  });

  it('hashes text as UTF-8 and bytes as they are', async () => {
    for (const v of vectors.text) expect(await root.computeProofHash(v.value)).toBe(v.proofHash);
    for (const v of vectors.bytes) expect(await root.computeProofHash(Buffer.from(v.hex, 'hex'))).toBe(v.proofHash);
  });

  it('refuses a lone surrogate and a number that is not finite with TypeError', async () => {
    for (const v of vectors.rejected) await expect(root.computeProofHash(v)).rejects.toThrow(TypeError);
  });
});
