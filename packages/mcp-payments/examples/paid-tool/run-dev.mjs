#!/usr/bin/env node
import {execFileSync} from 'node:child_process';
import {registerHooks} from 'node:module';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TSC = join(ROOT, 'node_modules/.bin/tsc');

execFileSync(TSC, ['-p', 'tsconfig.build.json'], {cwd: ROOT, stdio: 'inherit'});
execFileSync(TSC, ['-p', 'tsconfig.examples.json'], {cwd: ROOT, stdio: 'inherit'});

const SUBPATHS = {
  '@getonlane/mcp-payments': 'dist/index.js',
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.hasOwn(SUBPATHS, specifier)) {
      return {shortCircuit: true, url: pathToFileURL(join(ROOT, SUBPATHS[specifier])).href};
    }
    return nextResolve(specifier, context);
  },
});

const {startPaidToolDemoServer} = await import(
  pathToFileURL(join(ROOT, '.examples-dist/examples/paid-tool/src/dev.js')).href
);

const running = await startPaidToolDemoServer();
console.log('\nLane Paid-Tool Demo MCP Server (@getonlane/mcp-payments — zero adapters, zero catalog)');
console.log(`  MCP endpoint:      ${running.mcpUrl}`);
console.log(`  Signing JWKS:      ${running.sigJwksUrl}`);
console.log('\nTry it:');
console.log(`  curl -s ${running.sigJwksUrl} | jq .\n`);
