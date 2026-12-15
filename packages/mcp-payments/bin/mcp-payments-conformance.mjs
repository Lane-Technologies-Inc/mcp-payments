#!/usr/bin/env node
/**
 * @file Executable service conformance CLI for `mcp_payments.processor.v1` providers across `merchant.proto`,
 * `payment_processor.proto`, and `wallet.proto`.
 *
 * Usage:
 *   mcp-payments-conformance --smoke [--json]
 *   mcp-payments-conformance --provider <file.json|inline-json> [options]
 *   mcp-payments-conformance --url <base-url> --service <ServiceName> [options]
 *   mcp-payments-conformance --list [--smoke] [--domain <merchant|payment_processor|wallet>] [--service <name>] [--json]
 */

import {existsSync, readFileSync, realpathSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {importJWK} from 'jose';
import {generateConformanceFixtures, listConformanceChecks, runConformance, runServiceConformance, runSmokeChecks} from '../dist/conformance.js';
import {defineProvider} from '../dist/transport/providers.js';

const HELP = `Usage:
  mcp-payments-conformance --smoke [--json]
  mcp-payments-conformance --provider <path-or-json> [options]
  mcp-payments-conformance --url <base-url> [--service <name>] [--domain <domain>] [options]
  mcp-payments-conformance --list [--smoke] [--service <name>] [--domain <domain>] [--json]
  mcp-payments-conformance --fixtures [--service <name>] [--domain <domain>]

Validate the packaged @getonlane/mcp-payments SDK (--smoke) and/or any merchant,
payment processor, or wallet service implementation against the open
mcp_payments.processor.v1 conformance suite.

Target options (choose --smoke, --provider, or --url):
  --smoke                         Run the packaged SDK & consumer smoke checks (combinable with --provider/--url)
  --provider <path-or-json>       Path to a Provider JSON file or inline Provider JSON
  --url <base-url>                Base URL of a running Connect server (alternative to --provider)
  --service <name[,name...]>      Filter to one or more services (repeatable; e.g. BuyerVaultService)
  --domain <domain>               Filter to a domain: merchant, payment_processor, wallet, or all
  --issuer <url>                  Processor issuer URL for --url (defaults to <base-url>/client)
  --fixtures-file <path|json>     Run a custom JSON conformance fixture suite instead of the built-in fixtures

Credentials & headers:
  --client-id <id>                Server client ID (falls back to LANE_CLIENT_ID)
  --client-secret <secret>        Server client secret (falls back to LANE_CLIENT_SECRET)
  --header <Name: Value>          Custom request header (repeatable)
  --headers-json <json>           JSON object of custom request headers
  --refused-client-id <id>        Server client ID expected to be rejected as unauthenticated
  --refused-client-secret <sec>   Server client secret expected to be rejected as unauthenticated
  --refused-header <Name: Value>  Custom request header expected to be rejected (repeatable)
  --refused-headers-json <json>   JSON object of custom headers expected to be rejected
  --resource <url>                Merchant MCP resource URL
  --signing-key-jwk <path|json>   Merchant signing private key JWK file or inline JSON
  --wallet-key-jwk <path|json>    Wallet signing private key JWK file or inline JSON

Output & inspection:
  --list                          List available conformance checks and exit
  --fixtures                      Print the generated JSON conformance fixture suite and exit
  --json                          Print output as JSON
  -h, --help                      Show this help message
`;

function parseHeaderFlag(raw, flag) {
  const sep = raw.indexOf(':');
  if (sep <= 0) throw new Error(`${flag} must be formatted as "Name: Value"`);
  const name = raw.slice(0, sep).trim();
  const value = raw.slice(sep + 1).trim();
  if (!name) throw new Error(`${flag} requires a non-empty header name`);
  return [name, value];
}

/** Parses CLI flags from `argv`. */
export function parseConformanceArgs(argv) {
  const out = {
    help: false,
    list: false,
    fixtures: false,
    fixturesFile: undefined,
    smoke: false,
    json: false,
    provider: undefined,
    url: undefined,
    services: [],
    domain: undefined,
    issuer: undefined,
    clientId: undefined,
    clientSecret: undefined,
    headers: {},
    headersJson: undefined,
    resource: undefined,
    refusedClientId: undefined,
    refusedClientSecret: undefined,
    refusedHeaders: {},
    refusedHeadersJson: undefined,
    signingKeyJwk: undefined,
    walletKeyJwk: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      out.help = true;
      continue;
    }
    if (arg === '--list') {
      out.list = true;
      continue;
    }
    if (arg === '--fixtures') {
      out.fixtures = true;
      continue;
    }
    if (arg === '--smoke') {
      out.smoke = true;
      continue;
    }
    if (arg === '--json') {
      out.json = true;
      continue;
    }
    const readValue = (flag) => {
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
      if (arg === flag) {
        if (i + 1 >= argv.length) throw new Error(`${flag} requires a value`);
        return argv[++i];
      }
      return undefined;
    };
    const provider = readValue('--provider');
    if (provider !== undefined) {
      out.provider = provider;
      continue;
    }
    const url = readValue('--url');
    if (url !== undefined) {
      out.url = url;
      continue;
    }
    const service = readValue('--service');
    if (service !== undefined) {
      for (const part of service.split(',')) {
        const trimmed = part.trim();
        if (trimmed) out.services.push(trimmed);
      }
      continue;
    }
    const domain = readValue('--domain');
    if (domain !== undefined) {
      out.domain = domain;
      continue;
    }
    const issuer = readValue('--issuer');
    if (issuer !== undefined) {
      out.issuer = issuer;
      continue;
    }
    const fixturesFile = readValue('--fixtures-file');
    if (fixturesFile !== undefined) {
      out.fixturesFile = fixturesFile;
      continue;
    }
    const clientId = readValue('--client-id');
    if (clientId !== undefined) {
      out.clientId = clientId;
      continue;
    }
    const clientSecret = readValue('--client-secret');
    if (clientSecret !== undefined) {
      out.clientSecret = clientSecret;
      continue;
    }
    const header = readValue('--header');
    if (header !== undefined) {
      const [name, value] = parseHeaderFlag(header, '--header');
      out.headers[name] = value;
      continue;
    }
    const headersJson = readValue('--headers-json');
    if (headersJson !== undefined) {
      out.headersJson = headersJson;
      continue;
    }
    const resource = readValue('--resource');
    if (resource !== undefined) {
      out.resource = resource;
      continue;
    }
    const refusedClientId = readValue('--refused-client-id');
    if (refusedClientId !== undefined) {
      out.refusedClientId = refusedClientId;
      continue;
    }
    const refusedClientSecret = readValue('--refused-client-secret');
    if (refusedClientSecret !== undefined) {
      out.refusedClientSecret = refusedClientSecret;
      continue;
    }
    const refusedHeader = readValue('--refused-header');
    if (refusedHeader !== undefined) {
      const [name, value] = parseHeaderFlag(refusedHeader, '--refused-header');
      out.refusedHeaders[name] = value;
      continue;
    }
    const refusedHeadersJson = readValue('--refused-headers-json');
    if (refusedHeadersJson !== undefined) {
      out.refusedHeadersJson = refusedHeadersJson;
      continue;
    }
    const signingKeyJwk = readValue('--signing-key-jwk');
    if (signingKeyJwk !== undefined) {
      out.signingKeyJwk = signingKeyJwk;
      continue;
    }
    const walletKeyJwk = readValue('--wallet-key-jwk');
    if (walletKeyJwk !== undefined) {
      out.walletKeyJwk = walletKeyJwk;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  return out;
}

function loadJsonInput(spec, readFile) {
  const trimmed = spec.trim();
  const raw = trimmed.startsWith('{') ? trimmed : readFile(trimmed);
  return JSON.parse(raw);
}

async function loadKeyPairFromJwk(spec, readFile, fallbackKid) {
  const jwk = loadJsonInput(spec, readFile);
  const alg = typeof jwk.alg === 'string' && jwk.alg.trim() !== '' ? jwk.alg : jwk.kty === 'OKP' ? 'EdDSA' : 'ES256';
  const kid = typeof jwk.kid === 'string' && jwk.kid.trim() !== '' ? jwk.kid : fallbackKid;
  const privateKey = await importJWK(jwk, alg);
  const privateFields = new Set(['d', 'p', 'q', 'dp', 'dq', 'qi']);
  const pubJwk = Object.fromEntries(Object.entries(jwk).filter(([k]) => !privateFields.has(k)));
  const publicKey = await importJWK(pubJwk, alg);
  return {kid, alg, privateKey, publicKey};
}

function formatTable(label, baseUrl, checks) {
  const lines = [`Conformance report for ${label} (${baseUrl}):`];
  const width = Math.max(...checks.map((c) => c.name.length), 10);
  for (const check of checks) {
    const badge = check.status === 'passed' ? 'PASS' : check.status === 'failed' ? 'FAIL' : 'SKIP';
    const suffix = check.detail ? ` — ${check.detail}` : '';
    lines.push(`  [${badge}] ${check.name.padEnd(width)}${suffix}`);
  }
  const passed = checks.filter((c) => c.status === 'passed').length;
  const failed = checks.filter((c) => c.status === 'failed').length;
  const skipped = checks.filter((c) => c.status === 'unsupported').length;
  lines.push(`Summary: ${passed} passed, ${failed} failed, ${skipped} unsupported.`);
  return `${lines.join('\n')}\n`;
}

function formatCheckList(specs) {
  const lines = ['Available conformance checks:'];
  const width = Math.max(...specs.map((s) => s.name.length), 10);
  for (const spec of specs) {
    const svcs =
      spec.services.length > 0
        ? spec.services.map((s) => s.split('.').pop()).join(', ')
        : spec.domain === 'smoke'
          ? 'sdk package'
          : 'any declared service';
    lines.push(`  ${spec.name.padEnd(width)}  [${spec.domain}] (${svcs}) — ${spec.description}`);
  }
  lines.push(`Total: ${specs.length} checks.`);
  return `${lines.join('\n')}\n`;
}

/**
 * Runs the conformance CLI with injectable I/O, environment, and transport hooks for unit testing.
 * Returns process exit code `0` when zero checks failed and at least one check passed, else `1`.
 */
export async function runConformanceCli(argv, deps = {}) {
  const stdout = deps.stdout ?? ((text) => process.stdout.write(text));
  const stderr = deps.stderr ?? ((text) => process.stderr.write(text));
  const env = deps.env ?? process.env;
  const readFile =
    deps.readFile ??
    ((path) => {
      const full = resolve(path);
      if (!existsSync(full)) throw new Error(`file not found: ${full}`);
      return readFileSync(full, 'utf8');
    });

  let args;
  try {
    args = parseConformanceArgs(argv);
  } catch (err) {
    stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n\n${HELP}`);
    return 1;
  }

  if (args.help) {
    stdout(HELP);
    return 0;
  }

  if (args.list) {
    let specs;
    try {
      specs = listConformanceChecks({
        ...(args.services.length > 0 ? {services: args.services} : {}),
        ...(args.domain !== undefined ? {domain: args.domain} : {}),
        ...(args.smoke ? {smoke: true} : {}),
      });
    } catch (err) {
      stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
    if (args.json) {
      stdout(`${JSON.stringify({checks: specs}, null, 2)}\n`);
    } else {
      stdout(formatCheckList(specs));
    }
    return 0;
  }

  if (args.fixtures) {
    let generated;
    try {
      generated = generateConformanceFixtures({
        ...(args.services.length > 0 ? {services: args.services} : {}),
        ...(args.domain !== undefined ? {domain: args.domain} : {}),
      });
    } catch (err) {
      stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
    stdout(`${JSON.stringify(generated, null, 2)}\n`);
    return 0;
  }

  if (!args.provider && !args.url && !args.smoke) {
    stderr(`Error: --provider, --url, or --smoke is required\n\n${HELP}`);
    return 1;
  }

  let smokeChecks = [];
  if (args.smoke) {
    try {
      const smokeRunner = deps.runSmokeChecks ?? runSmokeChecks;
      const smokeReport = await smokeRunner();
      smokeChecks = [...smokeReport.checks];
    } catch (err) {
      stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  if (!args.provider && !args.url) {
    const passed = smokeChecks.filter((c) => c.status === 'passed').length;
    const failed = smokeChecks.filter((c) => c.status === 'failed').length;
    if (args.json) {
      stdout(`${JSON.stringify({provider: {id: 'sdk-smoke', baseUrl: 'local'}, ok: failed === 0 && passed > 0, checks: smokeChecks}, null, 2)}\n`);
    } else {
      stdout(formatTable('@getonlane/mcp-payments', 'smoke', smokeChecks));
    }
    return failed === 0 && passed > 0 ? 0 : 1;
  }

  let provider;
  if (args.provider) {
    try {
      provider = defineProvider(loadJsonInput(args.provider, readFile));
    } catch (err) {
      stderr(`Error loading provider: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  let headers;
  if (args.headersJson !== undefined) {
    try {
      headers = {...JSON.parse(args.headersJson), ...args.headers};
    } catch (err) {
      stderr(`Error parsing --headers-json: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  } else if (Object.keys(args.headers).length > 0) {
    headers = args.headers;
  }

  const clientId = args.clientId ?? (headers === undefined ? env.LANE_CLIENT_ID : undefined);
  const clientSecret = args.clientSecret ?? (headers === undefined ? env.LANE_CLIENT_SECRET : undefined);

  let refusedHeaders;
  if (args.refusedHeadersJson !== undefined) {
    try {
      refusedHeaders = {...JSON.parse(args.refusedHeadersJson), ...args.refusedHeaders};
    } catch (err) {
      stderr(`Error parsing --refused-headers-json: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  } else if (Object.keys(args.refusedHeaders).length > 0) {
    refusedHeaders = args.refusedHeaders;
  }

  let resource;
  if (args.resource !== undefined) {
    try {
      resource = new URL(args.resource);
    } catch {
      stderr(`Error: --resource must be a valid URL, got "${args.resource}"\n`);
      return 1;
    }
  }

  let signingKeys = deps.signingKeys;
  if (signingKeys === undefined && args.signingKeyJwk !== undefined) {
    try {
      signingKeys = await loadKeyPairFromJwk(args.signingKeyJwk, readFile, 'cli-merchant-key');
    } catch (err) {
      stderr(`Error loading --signing-key-jwk: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  let walletKey = deps.walletKey;
  if (walletKey === undefined && args.walletKeyJwk !== undefined) {
    try {
      walletKey = await loadKeyPairFromJwk(args.walletKeyJwk, readFile, 'cli-wallet-key');
    } catch (err) {
      stderr(`Error loading --wallet-key-jwk: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  let fixtures;
  if (args.fixturesFile !== undefined) {
    try {
      fixtures = loadJsonInput(args.fixturesFile, readFile);
    } catch (err) {
      stderr(`Error loading --fixtures-file: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  const sharedOptions = {
    ...(clientId !== undefined ? {clientId} : {}),
    ...(clientSecret !== undefined ? {clientSecret} : {}),
    ...(headers !== undefined ? {headers} : {}),
    ...(resource !== undefined ? {resource} : {}),
    ...(args.refusedClientId !== undefined ? {refusedClientId: args.refusedClientId} : {}),
    ...(args.refusedClientSecret !== undefined ? {refusedClientSecret: args.refusedClientSecret} : {}),
    ...(refusedHeaders !== undefined ? {refusedHeaders} : {}),
    ...(args.services.length > 0 ? {services: args.services} : {}),
    ...(args.domain !== undefined ? {domain: args.domain} : {}),
    ...(fixtures !== undefined ? {fixtures} : {}),
    ...(deps.fetchImpl !== undefined ? {fetchImpl: deps.fetchImpl} : {}),
    ...(signingKeys !== undefined ? {signingKeys} : {}),
    ...(walletKey !== undefined ? {walletKey} : {}),
  };

  let checks;
  let targetLabel;
  let targetBaseUrl;
  try {
    if (provider) {
      const runner = deps.runConformance ?? runConformance;
      checks = await runner(provider, sharedOptions);
      targetLabel = provider.id;
      targetBaseUrl = provider.baseUrl;
    } else {
      const report = await runServiceConformance({
        baseUrl: args.url,
        ...(args.issuer !== undefined ? {issuer: args.issuer} : {}),
        ...sharedOptions,
      });
      checks = report.checks;
      targetLabel = 'conformance-target';
      targetBaseUrl = args.url;
    }
  } catch (err) {
    stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  const allChecks = [...smokeChecks, ...checks];
  const passed = allChecks.filter((c) => c.status === 'passed').length;
  const failed = allChecks.filter((c) => c.status === 'failed').length;
  if (args.json) {
    stdout(`${JSON.stringify({provider: {id: targetLabel, baseUrl: targetBaseUrl}, ok: failed === 0 && passed > 0, checks: allChecks}, null, 2)}\n`);
  } else {
    stdout(formatTable(targetLabel, targetBaseUrl, allChecks));
  }
  return failed === 0 && passed > 0 ? 0 : 1;
}

function isDirectCliInvocation() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectCliInvocation()) {
  runConformanceCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`Fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
