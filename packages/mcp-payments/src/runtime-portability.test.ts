import {readdirSync, readFileSync} from 'node:fs';
import {join, relative} from 'node:path';
import ts from 'typescript';
import {describe, expect, it} from 'vitest';

const srcDir = join(__dirname, '.');

const NODE_ALLOWED_FILES = new Set(['cli-env.ts', 'doctor.ts', 'doctor-scan.ts', 'try.ts']);
const NODE_ALLOWED_DIRS = new Set(['conformance']);

function walk(dir: string): string[] {
  return readdirSync(dir, {withFileTypes: true}).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

const sourceFiles = walk(srcDir)
  .map((f) => relative(srcDir, f).replace(/\\/g, '/'))
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  .sort();

const isNodeAllowed = (file: string): boolean => {
  if (NODE_ALLOWED_FILES.has(file)) return true;
  const slash = file.indexOf('/');
  return slash !== -1 && NODE_ALLOWED_DIRS.has(file.slice(0, slash));
};

describe('runtime portability of the core SDK', () => {
  it('keeps the CLI and conformance Node allowlist aligned with real files in src', () => {
    for (const file of NODE_ALLOWED_FILES) {
      expect(sourceFiles).toContain(file);
    }
    expect(sourceFiles.some((f) => f.startsWith('conformance/'))).toBe(true);
  });

  it('imports no node:* builtin and references no Buffer outside the CLI and conformance allowlist', () => {
    const nodeImports: string[] = [];
    const bufferRefs: string[] = [];

    for (const file of sourceFiles) {
      if (isNodeAllowed(file)) continue;
      const text = readFileSync(join(srcDir, file), 'utf8');
      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node): void => {
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          if (node.moduleSpecifier.text.startsWith('node:')) {
            nodeImports.push(`${file}: ${node.moduleSpecifier.text}`);
          }
        }
        if (ts.isCallExpression(node)) {
          const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
          const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
          if ((isDynImport || isRequire) && node.arguments.length > 0 && ts.isStringLiteral(node.arguments[0]!)) {
            if (node.arguments[0]!.text.startsWith('node:')) {
              nodeImports.push(`${file}: ${node.arguments[0]!.text}`);
            }
          }
        }
        if (ts.isIdentifier(node) && node.text === 'Buffer') {
          bufferRefs.push(`${file}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    expect(nodeImports).toEqual([]);
    expect(bufferRefs).toEqual([]);
  });
});
