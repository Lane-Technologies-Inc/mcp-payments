import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {exportJWK} from 'jose';
import {describe, expect, it} from 'vitest';
import {generateLaneKeyPair} from '../src/signing.js';
import {createCustomProcessor} from '../../../examples/custom-processor/src/server.js';
import {runConformanceCli} from './mcp-payments-conformance.mjs';

const LOCAL_PROVIDER_JSON_PATH = join(__dirname, '../examples/custom-processor/provider.json');
const PROVIDER_JSON_PATH = existsSync(LOCAL_PROVIDER_JSON_PATH)
  ? LOCAL_PROVIDER_JSON_PATH
  : join(__dirname, '../../../examples/custom-processor/provider.json');

describe('mcp-payments-conformance CLI', () => {
  it('keeps the original package-name invocation for conformance flags', () => {
    const list = (file: string) => execFileSync(process.execPath, [join(__dirname, file), '--list', '--smoke', '--json'], {encoding: 'utf8'});
    const original = list('mcp-payments-conformance.mjs');
    expect(JSON.parse(original).checks.length).toBeGreaterThan(0);
    expect(list('mcp-payments.mjs')).toBe(original);
  });

  it('prints usage and exits 0 for --help, lists checks for --list, and exits 1 when target is omitted', async () => {
    let out = '';
    let err = '';
    expect(await runConformanceCli(['--help'], {stdout: (s: string) => (out += s), stderr: (s: string) => (err += s)})).toBe(0);
    expect(out).toContain('mcp-payments-conformance');
    expect(err).toBe('');

    out = '';
    err = '';
    expect(await runConformanceCli(['--list', '--service', 'LineItemService', '--json'], {stdout: (s: string) => (out += s), stderr: (s: string) => (err += s)})).toBe(0);
    const listed = JSON.parse(out) as {checks: Array<{name: string}>};
    expect(listed.checks.map((c) => c.name)).toEqual(['unauthenticated', 'line_items.round_trip']);

    out = '';
    err = '';
    expect(await runConformanceCli(['--list', '--smoke', '--json'], {stdout: (s: string) => (out += s), stderr: (s: string) => (err += s)})).toBe(0);
    const listedSmoke = JSON.parse(out) as {checks: Array<{name: string}>};
    expect(listedSmoke.checks.some((c) => c.name === 'smoke.removed_subpaths')).toBe(true);

    out = '';
    err = '';
    expect(await runConformanceCli([], {stdout: (s: string) => (out += s), stderr: (s: string) => (err += s)})).toBe(1);
    expect(err).toContain('--provider, --url, or --smoke is required');

    out = '';
    err = '';
    expect(await runConformanceCli(['--list', '--service', 'UnknownService'], {stdout: (s: string) => (out += s), stderr: (s: string) => (err += s)})).toBe(1);
    expect(err).toContain('unknown service');

    out = '';
    err = '';
    expect(await runConformanceCli(['--fixtures'], {stdout: (s: string) => (out += s), stderr: (s: string) => (err += s)})).toBe(1);
    expect(err).toContain('unknown argument: --fixtures');
  });

  it('validates the standalone custom processor from provider.json in both table and --json modes with zero sockets', async () => {
    const [merchantKey, walletKey] = await Promise.all([
      generateLaneKeyPair({kid: 'cli-m-1'}),
      generateLaneKeyPair({kid: 'cli-w-1'}),
    ]);
    const server = await createCustomProcessor({
      auth: {type: 'basic', username: 'mcpc_cli', password: 'mcps_test_cli'},
      merchantPublicKey: merchantKey.publicKey,
      walletPublicKey: walletKey.publicKey,
    });

    let table = '';
    const code1 = await runConformanceCli(
      ['--provider', PROVIDER_JSON_PATH, '--client-id', 'mcpc_cli', '--client-secret', 'mcps_test_cli'],
      {
        stdout: (s: string) => (table += s),
        stderr: () => undefined,
        fetchImpl: server.fetch,
        signingKeys: merchantKey,
        walletKey,
      },
    );
    expect(code1).toBe(0);
    expect(table).toContain('[PASS] rpcs.processor.CheckoutService');
    expect(table).toContain('[PASS] rpcs.processor.BillingService');
    expect(table).toContain('[PASS] rpcs.processor.DisputeService');
    expect(table).toContain('[PASS] processor.session_round_trip');
    expect(table).toContain('[PASS] processor.cart_immutability');
    expect(table).toContain('0 failed');

    let jsonOut = '';
    const inlineProvider = readFileSync(PROVIDER_JSON_PATH, 'utf8');
    const code2 = await runConformanceCli(['--provider', inlineProvider, '--json'], {
      stdout: (s: string) => (jsonOut += s),
      stderr: () => undefined,
      env: {LANE_CLIENT_ID: 'mcpc_cli', LANE_CLIENT_SECRET: 'mcps_test_cli'},
      fetchImpl: server.fetch,
      signingKeys: merchantKey,
      walletKey,
    });
    expect(code2).toBe(0);
    const parsed = JSON.parse(jsonOut) as {ok: boolean; checks: Array<{name: string; status: string}>};
    expect(parsed.ok).toBe(true);
    expect(parsed.checks.filter((c) => c.status === 'failed')).toEqual([]);
  });

  it('validates individual services using --url, --service, --signing-key-jwk, and --wallet-key-jwk', async () => {
    const [merchantKey, walletKey] = await Promise.all([
      generateLaneKeyPair({kid: 'cli-jwk-m'}),
      generateLaneKeyPair({kid: 'cli-jwk-w'}),
    ]);
    const merchantJwk = JSON.stringify({...(await exportJWK(merchantKey.privateKey)), kid: merchantKey.kid, alg: merchantKey.alg});
    const walletJwk = JSON.stringify({...(await exportJWK(walletKey.privateKey)), kid: walletKey.kid, alg: walletKey.alg});
    const server = await createCustomProcessor({
      auth: {type: 'basic', username: 'mcpc_url', password: 'mcps_test_url'},
      baseUrl: 'http://127.0.0.1:3009',
      merchantPublicKey: merchantKey.publicKey,
      walletPublicKey: walletKey.publicKey,
    });

    let disputeOut = '';
    const disputeCode = await runConformanceCli(
      [
        '--url',
        'http://127.0.0.1:3009',
        '--service',
        'mcp_payments.processor.v1.DisputeService',
        '--client-id',
        'mcpc_url',
        '--client-secret',
        'mcps_test_url',
        '--json',
      ],
      {stdout: (s: string) => (disputeOut += s), stderr: () => undefined, fetchImpl: server.fetch},
    );
    expect(disputeCode).toBe(0);
    const disputeParsed = JSON.parse(disputeOut) as {ok: boolean; checks: Array<{name: string; status: string}>};
    expect(disputeParsed.ok).toBe(true);
    expect(disputeParsed.checks).toEqual([
      {name: 'unauthenticated', status: 'passed'},
      {name: 'rpcs.processor.DisputeService', status: 'passed'},
    ]);

    let walletOut = '';
    const walletCode = await runConformanceCli(
      [
        '--url',
        'http://127.0.0.1:3009',
        '--service',
        'mcp_payments.processor.v1.CheckoutService',
        '--client-id',
        'mcpc_url',
        '--client-secret',
        'mcps_test_url',
        '--signing-key-jwk',
        merchantJwk,
        '--wallet-key-jwk',
        walletJwk,
        '--json',
      ],
      {stdout: (s: string) => (walletOut += s), stderr: () => undefined, fetchImpl: server.fetch},
    );
    expect(walletCode).toBe(0);
    const walletParsed = JSON.parse(walletOut) as {ok: boolean; checks: Array<{name: string; status: string}>};
    expect(walletParsed.ok).toBe(true);
    expect(walletParsed.checks.filter((c) => c.status === 'passed').map((c) => c.name)).toEqual([
      'unauthenticated',
      'rpcs.processor.CheckoutService',
      'processor.session_round_trip',
      'processor.cart_immutability',
    ]);
  });

  it('returns exit code 1 when the server fails conformance checks', async () => {
    const server = await createCustomProcessor({auth: {type: 'basic', username: 'mcpc_expected', password: 'mcps_test_expected'}});
    let jsonOut = '';
    const code = await runConformanceCli(
      ['--provider', PROVIDER_JSON_PATH, '--client-id', 'mcpc_expected', '--client-secret', 'mcps_test_wrong', '--json'],
      {
        stdout: (s: string) => (jsonOut += s),
        stderr: () => undefined,
        fetchImpl: server.fetch,
      },
    );
    expect(code).toBe(1);
    const parsed = JSON.parse(jsonOut) as {ok: boolean; checks: Array<{status: string}>};
    expect(parsed.ok).toBe(false);
    expect(parsed.checks.some((c) => c.status === 'failed')).toBe(true);
  });

  it('supports --header and --headers-json for custom header schemes such as api_key_header', async () => {
    const [merchantKey, walletKey] = await Promise.all([
      generateLaneKeyPair({kid: 'cli-hdr-m'}),
      generateLaneKeyPair({kid: 'cli-hdr-w'}),
    ]);
    const server = await createCustomProcessor({
      auth: {type: 'api_key_header', apiKey: 'hdr_secret_1', headerName: 'x-processor-key'},
      merchantPublicKey: merchantKey.publicKey,
      walletPublicKey: walletKey.publicKey,
    });
    let jsonOut = '';
    const code = await runConformanceCli(
      [
        '--provider',
        JSON.stringify(server.providerJson),
        '--header',
        'x-processor-key: hdr_secret_1',
        '--json',
      ],
      {
        stdout: (s: string) => (jsonOut += s),
        stderr: () => undefined,
        fetchImpl: server.fetch,
        signingKeys: merchantKey,
        walletKey,
      },
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(jsonOut) as {ok: boolean; checks: Array<{status: string}>};
    expect(parsed.ok).toBe(true);
  });

  it('runs packaged SDK smoke checks via --smoke standalone and combined with service conformance', async () => {
    let smokeTable = '';
    const smokeCode = await runConformanceCli(['--smoke'], {
      stdout: (s: string) => (smokeTable += s),
      stderr: () => undefined,
    });
    expect(smokeCode).toBe(0);
    expect(smokeTable).toContain('[PASS] smoke.removed_subpaths');
    expect(smokeTable).toContain('[PASS] smoke.client_and_signer');
    expect(smokeTable).toContain('[PASS] smoke.proto_round_trip');
    expect(smokeTable).toContain('0 failed');

    const server = await createCustomProcessor({
      auth: {type: 'basic', username: 'mcpc_combo', password: 'mcps_test_combo'},
      baseUrl: 'http://127.0.0.1:3012',
    });
    let combinedOut = '';
    const combinedCode = await runConformanceCli(
      [
        '--smoke',
        '--url',
        'http://127.0.0.1:3012',
        '--service',
        'mcp_payments.processor.v1.CheckoutService',
        '--client-id',
        'mcpc_combo',
        '--client-secret',
        'mcps_test_combo',
        '--json',
      ],
      {stdout: (s: string) => (combinedOut += s), stderr: () => undefined, fetchImpl: server.fetch},
    );
    expect(combinedCode).toBe(0);
    const parsed = JSON.parse(combinedOut) as {ok: boolean; checks: Array<{name: string; status: string}>};
    expect(parsed.ok).toBe(true);
    expect(parsed.checks.some((c) => c.name === 'smoke.removed_subpaths' && c.status === 'passed')).toBe(true);
    expect(parsed.checks.some((c) => c.name === 'processor.session_round_trip' && c.status === 'passed')).toBe(true);
  });
});
