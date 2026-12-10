import {readdirSync, readFileSync} from 'node:fs';
import {join, relative} from 'node:path';
import ts from 'typescript';
import {describe, expect, it} from 'vitest';

const srcDir = join(__dirname, '.');

function walk(dir: string): string[] {
  return readdirSync(dir, {withFileTypes: true}).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

const files = walk(srcDir)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  .map((f) => relative(srcDir, f).replace(/\\/g, '/'))
  .filter((f) => !f.startsWith('gen/'))
  .sort();

const parsed = files.map((file) => {
  const text = readFileSync(join(srcDir, file), 'utf8');
  return {file, text, sf: ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)};
});

const isJsDoc = (text: string, range: ts.CommentRange): boolean =>
  range.kind === ts.SyntaxKind.MultiLineCommentTrivia && text.startsWith('/**', range.pos) && !text.startsWith('/**/', range.pos);

function fileHeader(text: string): ts.CommentRange | null {
  const first = ts.getLeadingCommentRanges(text, 0)?.[0];
  if (!first || first.pos !== 0 || !isJsDoc(text, first)) return null;
  const lines = text
    .slice(first.pos + 3, first.end - 2)
    .split('\n')
    .map((l) => l.replace(/^\s*\*?\s?/, '').trim())
    .filter(Boolean);
  return lines[0]?.startsWith('@file') ? first : null;
}

const exported = (node: ts.Node): boolean =>
  ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

type Declaration = {node: ts.Node; kind: string; name: string};

function declarations(sf: ts.SourceFile): Declaration[] {
  const found: Declaration[] = [];
  const seenFunctions = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node)) found.push({node, kind: 'class', name: node.name?.text ?? 'default'});
    else if (ts.isInterfaceDeclaration(node)) found.push({node, kind: 'interface', name: node.name.text});
    else if (ts.isTypeAliasDeclaration(node)) found.push({node, kind: 'type', name: node.name.text});
    else if (ts.isEnumDeclaration(node)) found.push({node, kind: 'enum', name: node.name.text});
    else if (ts.isFunctionDeclaration(node) && exported(node)) {
      const name = node.name?.text ?? 'default';
      if (!seenFunctions.has(name)) found.push({node, kind: 'function', name});
      seenFunctions.add(name);
    } else if (ts.isVariableStatement(node) && exported(node)) {
      const names = node.declarationList.declarations.map((d) => d.name.getText(sf)).join(', ');
      found.push({node, kind: 'variable', name: names});
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

describe('JSDoc headers', () => {
  it('opens every src file with a JSDoc block whose first line is an @file tag', () => {
    const missing = parsed.filter(({text}) => !fileHeader(text)).map(({file}) => `${file}:1 file @file has no JSDoc`);
    expect(missing).toEqual([]);
  });

  it('documents every class, interface, type alias and enum, and every exported function and variable', () => {
    const missing: string[] = [];
    for (const {file, text, sf} of parsed) {
      const header = fileHeader(text);
      for (const {node, kind, name} of declarations(sf)) {
        const docs = (ts.getLeadingCommentRanges(text, node.pos) ?? []).filter(
          (r) => isJsDoc(text, r) && r.pos !== header?.pos,
        );
        if (docs.length > 0) continue;
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        missing.push(`${file}:${line} ${kind} ${name} has no JSDoc`);
      }
    }
    expect(missing).toEqual([]);
  });
});
