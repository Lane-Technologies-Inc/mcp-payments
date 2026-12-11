#!/usr/bin/env node
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';

const scriptRoot = fileURLToPath(new URL('../..', import.meta.url));
const root = existsSync(join(scriptRoot, 'buf.yaml'))
  ? scriptRoot
  : join(scriptRoot, 'packages', 'mcp-payments-proto');
const bin = join(root, 'node_modules', '.bin');
const current = join(root, 'src', 'gen');

const walk = (dir) =>
  existsSync(dir)
    ? readdirSync(dir, {withFileTypes: true}).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))
    : [];
const tree = (dir) => new Map(walk(dir).map((f) => [relative(dir, f), readFileSync(f, 'utf8')]));

const out = mkdtempSync(join(tmpdir(), 'lane-proto-check-'));
try {
  execFileSync(join(bin, 'buf'), ['generate', '-o', out], {cwd: root, stdio: 'inherit', env: {...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`}});
  const fresh = tree(join(out, 'src', 'gen'));
  const checked = tree(current);
  const differ = [...new Set([...fresh.keys(), ...checked.keys()])].filter((f) => fresh.get(f) !== checked.get(f)).sort();
  if (differ.length) {
    process.stderr.write(`src/gen differs from a fresh buf generate of proto/ in: ${differ.join(', ')}. Run \`pnpm proto:generate\` and commit src/gen.\n`);
    process.exit(1);
  }
  process.stdout.write(`src/gen matches proto/ (${fresh.size} files).\n`);
} finally {
  rmSync(out, {recursive: true, force: true});
}
