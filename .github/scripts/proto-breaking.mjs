#!/usr/bin/env node
import {execFileSync, spawnSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const scriptRoot = fileURLToPath(new URL('../..', import.meta.url));
const root = existsSync(join(scriptRoot, 'buf.yaml'))
  ? scriptRoot
  : join(scriptRoot, 'packages', 'mcp-payments-proto');
const ref = process.argv.find((a) => a.startsWith('--against='))?.slice('--against='.length) ?? 'origin/main';
const git = (args, opts = {}) => execFileSync('git', args, {cwd: root, maxBuffer: 64 * 1024 * 1024, ...opts});

if (spawnSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {cwd: root}).status !== 0) {
  process.stderr.write(`proto:breaking: the base ${ref} is not in this checkout. Fetch it (git fetch origin main) and run again.\n`);
  process.exit(1);
}
const prefix = git(['rev-parse', '--show-prefix'], {encoding: 'utf8'}).trim();
const protoPath = `${prefix}proto`;
if (spawnSync('git', ['cat-file', '-e', `${ref}:${protoPath}`], {cwd: root}).status !== 0) {
  process.stdout.write(`proto:breaking: ${ref} has no ${protoPath} yet, so the base has no proto contract to break. Nothing to compare.\n`);
  process.exit(0);
}

const base = mkdtempSync(join(tmpdir(), 'lane-proto-base-'));
try {
  const strip = prefix.split('/').filter(Boolean).length;
  const top = git(['rev-parse', '--show-toplevel'], {encoding: 'utf8'}).trim();
  const tar = git(['archive', '--format=tar', ref, protoPath], {cwd: top});
  execFileSync('tar', ['-xf', '-', '-C', base, ...(strip ? [`--strip-components=${strip}`] : [])], {input: tar});
  copyFileSync(join(root, 'buf.yaml'), join(base, 'buf.yaml'));
  const {status} = spawnSync(join(root, 'node_modules', '.bin', 'buf'), ['breaking', '--against', base], {cwd: root, stdio: 'inherit'});
  if (status !== 0) {
    process.stderr.write(`proto:breaking: proto/ breaks the contract of ${ref}.\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`proto:breaking: proto/ has no breaking change against ${ref}.\n`);
  }
} finally {
  rmSync(base, {recursive: true, force: true});
}
