import {readdirSync, readFileSync} from 'node:fs';
import {dirname, join, relative, resolve} from 'node:path';
import ts from 'typescript';
import {describe, expect, it, vi} from 'vitest';

const srcDir = join(__dirname, '.');

const LEAVES = ['lib'];
const SHARED = ['transport', 'line-items', 'mandates', 'signer', 'checkout', 'webhooks'];
const SIDES = ['client', 'conformance'];
const ROOT_DATA = ['definitions.ts', 'providers.json'];

function walk(dir: string): string[] {
  return readdirSync(dir, {withFileTypes: true}).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

const allFiles = walk(srcDir).map((f) => relative(srcDir, f).replace(/\\/g, '/')).sort();
const testFiles = allFiles.filter((f) => f.endsWith('.test.ts'));
const sourceFiles = allFiles.filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
const handWrittenFiles = sourceFiles;
const top = (file: string): string => (file.includes('/') ? file.slice(0, file.indexOf('/')) : '');
const folderOf = (file: string): string => top(file);
const sideOf = (file: string): string => (SIDES.includes(top(file)) ? top(file) : SHARED.includes(top(file)) ? 'shared' : top(file));

type Target = {default: string};
const pkg = JSON.parse(readFileSync(join(srcDir, '../package.json'), 'utf8')) as {
  exports: Record<string, string | Target>;
};
const SUBPATH_ENTRIES = Object.entries(pkg.exports).flatMap(([key, t]) =>
  key === '.' || typeof t === 'string' ? [] : [t.default.replace(/^\.\/dist\//, '').replace(/\.js$/, '.ts')],
);

type Edge = {from: string; to: string; spec: string; typeOnly: boolean; names: string[]};

const parsed = new Map(
  sourceFiles.map((f) => [f, ts.createSourceFile(f, readFileSync(join(srcDir, f), 'utf8'), ts.ScriptTarget.Latest, true)]),
);

function importsOf(file: string): Edge[] {
  const edges: Edge[] = [];
  for (const s of parsed.get(file)!.statements) {
    if (!(ts.isImportDeclaration(s) || ts.isExportDeclaration(s)) || !s.moduleSpecifier) continue;
    const spec = (s.moduleSpecifier as ts.StringLiteral).text;
    if (!spec.startsWith('.')) continue;
    const to = relative(srcDir, resolve(dirname(join(srcDir, file)), spec)).replace(/\\/g, '/').replace(/\.js$/, '.ts');
    const named = ts.isImportDeclaration(s) ? s.importClause?.namedBindings : s.exportClause;
    const elements = named && (ts.isNamedImports(named) || ts.isNamedExports(named)) ? [...named.elements] : [];
    const typeOnly = ts.isImportDeclaration(s)
      ? Boolean(s.importClause?.isTypeOnly) ||
        (!s.importClause?.name && elements.length > 0 && elements.every((e) => e.isTypeOnly))
      : s.isTypeOnly || (elements.length > 0 && elements.every((e) => e.isTypeOnly));
    edges.push({from: file, to, spec, typeOnly, names: elements.map((e) => (e.propertyName ?? e.name).text)});
  }
  return edges;
}

function hasRuntimeStatement(sf: ts.SourceFile): boolean {
  for (const s of sf.statements) {
    if (ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s) || ts.isImportDeclaration(s)) continue;
    if (ts.isExportDeclaration(s)) {
      if (s.isTypeOnly) continue;
      if (s.exportClause && ts.isNamedExports(s.exportClause) && s.exportClause.elements.every((e) => e.isTypeOnly)) continue;
      return true;
    }
    return true;
  }
  return false;
}

function findCycles(graph: Map<string, Set<string>>): string[] {
  const cycles: string[] = [];
  const state = new Map<string, 'open' | 'done'>();
  const stack: string[] = [];
  const visit = (n: string): void => {
    state.set(n, 'open');
    stack.push(n);
    for (const next of graph.get(n) ?? []) {
      if (state.get(next) === 'open') cycles.push([...stack.slice(stack.indexOf(next)), next].join(' -> '));
      else if (!state.has(next)) visit(next);
    }
    stack.pop();
    state.set(n, 'done');
  };
  for (const n of [...graph.keys()].sort()) if (!state.has(n)) visit(n);
  return cycles;
}

const edges = sourceFiles.flatMap(importsOf);
const crossing = edges.filter((e) => folderOf(e.from) !== folderOf(e.to) && !ROOT_DATA.includes(e.to));
const show = (e: Edge, rule: string): string => `${e.from} imports '${e.spec}': ${rule}`;

describe('package folder layout', () => {
  it('keeps src/definitions.ts a leaf that imports nothing from src', () => {
    expect(sourceFiles).toContain('definitions.ts');
    expect(edges.filter((e) => e.from === 'definitions.ts').map((e) => show(e, 'definitions.ts imports nothing'))).toEqual([]);
  });

  it('places every src folder in a known area with flat one-level hand-written folders', () => {
    const known = [...LEAVES, ...SHARED, ...SIDES];
    expect([...new Set([...sourceFiles, ...testFiles].map(top).filter(Boolean))].filter((d) => !known.includes(d))).toEqual([]);
    expect([...handWrittenFiles, ...testFiles].filter((f) => f.split('/').length > 2)).toEqual([]);
  });

  it('keeps fixtures, catch-all type files, internal index.ts barrels, and pure type-only files out of src', () => {
    expect(
      allFiles.filter(
        (f) => /(^|\/)(types\.ts|[^/]+\.types\.ts|[^/]+\.fixture\.[^/]+)$/.test(f) || f.includes('test-helpers/'),
      ),
    ).toEqual([]);
    expect(handWrittenFiles.filter((f) => f.endsWith('/index.ts'))).toEqual([]);
    expect(handWrittenFiles.filter((f) => !hasRuntimeStatement(parsed.get(f)!))).toEqual([]);
  });

  it('keeps lib a leaf: it imports only lib and the root data files', () => {
    const outside = edges.filter((e) => top(e.from) === 'lib' && top(e.to) !== 'lib' && !ROOT_DATA.includes(e.to));
    expect(outside.map((e) => show(e, 'lib imports only lib, definitions.ts and providers.json'))).toEqual([]);
  });

  it('keeps generated protos in @getonlane/mcp-payments-proto with no local src/gen and restricts runtime proto imports to lib and transport', () => {
    expect(sourceFiles.filter((f) => top(f) === 'gen')).toEqual([]);
    const protoRuntime: string[] = [];
    const clientProto: string[] = [];
    for (const [file, sf] of parsed) {
      for (const s of sf.statements) {
        if (!(ts.isImportDeclaration(s) || ts.isExportDeclaration(s)) || !s.moduleSpecifier) continue;
        const spec = (s.moduleSpecifier as ts.StringLiteral).text;
        if (!spec.startsWith('@getonlane/mcp-payments-proto')) continue;
        if (top(file) === 'client') clientProto.push(`${file}: ${spec}`);
        const named = ts.isImportDeclaration(s) ? s.importClause?.namedBindings : s.exportClause;
        const elements = named && (ts.isNamedImports(named) || ts.isNamedExports(named)) ? [...named.elements] : [];
        const typeOnly = ts.isImportDeclaration(s)
          ? Boolean(s.importClause?.isTypeOnly) || (!s.importClause?.name && elements.length > 0 && elements.every((e) => e.isTypeOnly))
          : s.isTypeOnly || (elements.length > 0 && elements.every((e) => e.isTypeOnly));
        if (!typeOnly && !['lib', 'transport'].includes(folderOf(file))) protoRuntime.push(`${file}: ${spec}`);
      }
    }
    expect(protoRuntime).toEqual([]);
    expect(clientProto).toEqual([]);
  });

  it('keeps the built-in provider entries out of the codecs: only transport, client/create-lane-payments.ts and providers.ts import them', () => {
    const BUILT_IN = ['LANE_PROCESSOR', 'LANE_WALLET', 'PROVIDERS'];
    const OWNERS = ['client/create-lane-payments.ts', 'providers.ts'];
    const readers = edges.filter((e) => top(e.from) !== 'transport' && !OWNERS.includes(e.from) && e.names.some((n) => BUILT_IN.includes(n)));
    expect(readers.map((e) => show(e, 'a codec or a feature takes its providers from the client, never from the built-in entries'))).toEqual([]);
  });

  it('imports zod nowhere in src', () => {
    expect(sourceFiles.filter((f) => /from ['"]zod['"]/.test(readFileSync(join(srcDir, f), 'utf8')))).toEqual([]);
  });

  it('keeps the shared features free of the client', () => {
    const up = crossing.filter((e) => sideOf(e.from) === 'shared' && SIDES.includes(top(e.to)));
    expect(up.map((e) => show(e, 'a shared feature never imports the client'))).toEqual([]);
  });

  it('contains no server engine or event store folders', () => {
    expect(sourceFiles.filter((f) => top(f) === 'engine' || top(f) === 'store')).toEqual([]);
  });

  it('keeps both folders and individual files free of import cycles', () => {
    const folderGraph = new Map<string, Set<string>>();
    for (const e of crossing) {
      const a = folderOf(e.from) || e.from;
      const b = folderOf(e.to) || e.to;
      folderGraph.set(a, (folderGraph.get(a) ?? new Set()).add(b));
    }
    expect(findCycles(folderGraph)).toEqual([]);

    const fileGraph = new Map<string, Set<string>>();
    for (const e of edges) {
      if (e.from === e.to) continue;
      fileGraph.set(e.from, (fileGraph.get(e.from) ?? new Set()).add(e.to));
    }
    expect(findCycles(fileGraph)).toEqual([]);
  });

  it('places every subpath export of package.json directly at the src root with no entrypoints folder', () => {
    expect(sourceFiles.filter((f) => top(f) === 'entrypoints')).toEqual([]);
    expect(SUBPATH_ENTRIES.filter((f) => f.includes('/') || !sourceFiles.includes(f))).toEqual([]);
  });

  it('serves nothing: no src module names a Fetch Request or Response type or builds a Response', () => {
    const named: string[] = [];
    for (const [file, sf] of parsed) {
      const visit = (node: ts.Node): void => {
        const name =
          ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)
            ? node.typeName.text
            : ts.isNewExpression(node) && ts.isIdentifier(node.expression)
              ? node.expression.text
              : null;
        if (name === 'Request' || name === 'Response') named.push(`${file}: ${node.getText(sf)}`);
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
    expect(named).toEqual([]);
  });

  it('loads every module as the first module of a fresh graph', async () => {
    const failures: string[] = [];
    for (const file of sourceFiles) {
      vi.resetModules();
      try {
        await import(join(srcDir, file));
      } catch (err) {
        failures.push(`${file}: ${(err as Error).message}`);
      }
    }
    expect(failures).toEqual([]);
  }, 60_000);
});
