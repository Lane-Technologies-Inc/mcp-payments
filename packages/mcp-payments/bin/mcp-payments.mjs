#!/usr/bin/env node

const usage = `Usage:
  npx @getonlane/mcp-payments setup --organization NAME [--env-file PATH]
  npx @getonlane/mcp-payments doctor [--paid NAME=PATTERN[:CENTS] ... --save FILE | --verify FILE] [--env-file PATH]
  npx @getonlane/mcp-payments try <tool> --args '{"key":"value"}' [--url http://127.0.0.1:4200/mcp] [--env-file PATH] [--token-env NAME]

  mcp-payments-conformance --help

try calls a local, fixed-price MCP tool with sandbox credentials. Open the printed link to approve.`;

async function loadCommand(name) {
  try {
    return await import(`../dist/${name}.js`);
  } catch (err) {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND') throw err;
    console.error(`The ${name} command requires optional CLI dependencies. Reinstall @getonlane/mcp-payments with optional dependencies enabled.`);
    process.exitCode = 1;
    return null;
  }
}

const [, , command, ...args] = process.argv;
if (command?.startsWith('-') && command !== '--help' && command !== '-h') {
  const {runConformanceCli} = await import('./mcp-payments-conformance.mjs');
  process.exitCode = await runConformanceCli([command, ...args]);
} else if (command === '--help' || command === '-h' || (command !== 'doctor' && args.includes('--help'))) {
  console.log(usage);
} else if (command === 'setup') {
  const {setup, SetupError} = await import('./setup.mjs');
  try {
    await setup(args);
  } catch (error) {
    console.error(error instanceof SetupError ? error.message : 'Setup failed. Check the arguments, local file permissions and network connection.');
    process.exitCode = 1;
  }
} else if (command === 'doctor') {
  const cli = await loadCommand('doctor');
  if (cli) await cli.doctor(args);
} else if (command === 'try') {
  const cli = await loadCommand('try');
  try {
    if (cli) await cli.tryTool(args);
  } catch (error) {
    // Transport errors can contain request headers and tool arguments.
    console.error(cli && error instanceof cli.TryError ? error.message : 'Sandbox request failed. Check the local MCP server, tool arguments and credentials.');
    process.exitCode = 1;
  }
} else {
  console.error(usage);
  process.exitCode = 1;
}
