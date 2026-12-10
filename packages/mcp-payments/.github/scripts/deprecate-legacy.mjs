#!/usr/bin/env node
/**
 * Deprecates the legacy `@getonlane/mcp-auth` npm package in favor of `@getonlane/mcp-payments`.
 * Runs in dry-run mode by default; pass `--execute` to run `npm deprecate`.
 */
import {execFileSync} from 'node:child_process';

export const LEGACY_NPM_PACKAGE = '@getonlane/mcp-auth';
export const REPLACEMENT_NPM_PACKAGE = '@getonlane/mcp-payments';
export const DEPRECATION_MESSAGE =
  'Deprecated: @getonlane/mcp-auth has been replaced by @getonlane/mcp-payments ' +
  '(pure AP2 payment-delivery SDK with zero Lane-as-AS, zero OAuth scope work, and zero Console config). ' +
  'See https://github.com/Lane-Technologies-Inc/mcp-payments.';

const args = process.argv.slice(2);
const execute = args.includes('--execute');
const rangeArg = args.find(a => a.startsWith('--range='))?.slice('--range='.length);
const target = rangeArg ? `${LEGACY_NPM_PACKAGE}@${rangeArg}` : LEGACY_NPM_PACKAGE;

const cmd = ['deprecate', target, DEPRECATION_MESSAGE, '--registry', 'https://registry.npmjs.org'];

if (!execute) {
  console.log('[dry-run] Would execute:');
  console.log(`  npm ${cmd.map(a => (a.includes(' ') ? JSON.stringify(a) : a)).join(' ')}`);
  console.log('\nRe-run with --execute (or trigger .github/workflows/deprecate-legacy.yml) once @getonlane/mcp-payments is live on npm.');
  process.exit(0);
}

execFileSync('npm', cmd, {stdio: 'inherit'});
console.log(`Deprecated ${target} on npm.`);
