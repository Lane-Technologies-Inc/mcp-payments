/** @file Local Streamable HTTP MCP client for the sandbox checkout walkthrough. */
import {setTimeout as sleep} from 'node:timers/promises';
import {parseArgs} from 'node:util';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import registry from './providers.json' with {type: 'json'};
import {sandboxCredentials} from './transport/auth.js';
import {loadEnv} from './cli-env.js';
import {GUEST_REF, SANDBOX_TRY} from './client/guest.js';

const hostedCheckout = registry.providers.find(p => p.role === 'ROLE_PROCESSOR' && p.id === 'lane')?.processor?.hostedCheckoutUrl;
const hostedOrigin = hostedCheckout && URL.parse(hostedCheckout)?.origin;

const READY_POLL_MS = 10_000;
const NOT_READY_LIMIT = 12;

/** Reads the public checkout page's own config. An unreadable answer is unknown and never stops a payment. */
async function cardsReady(approval: URL): Promise<boolean | undefined> {
  const url = new URL(approval);
  url.pathname = url.pathname.replace(/\/$/, '') + '/config';
  try {
    const response = await fetch(url, {redirect: 'error', signal: AbortSignal.timeout(5000)});
    const body = await response.json() as {data?: {merchantReady?: unknown} | null} | null;
    const ready = body?.data?.merchantReady;
    return typeof ready === 'boolean' ? ready : undefined;
  } catch { // best-effort: an unreadable config must not stop a payment
    return undefined;
  }
}

/** One display line, or nothing when the server runs an SDK that reports no total. */
function saleLine(items: unknown, cents: unknown): string | undefined {
  if (!Array.isArray(items) || !items.every(item => typeof item === 'string') || !Number.isSafeInteger(cents)) return undefined;
  const names = items.join(', ').replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 200);
  return `${names}: $${((cents as number) / 100).toFixed(2)} USD, sandbox test payment`;
}

/** Only static, CLI-owned errors are safe to display. */
export class TryError extends Error {}

function options(argv: string[]) {
  const {positionals, values} = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      args: {type: 'string', default: '{}'},
      url: {type: 'string', default: 'http://127.0.0.1:4200/mcp'},
      'token-env': {type: 'string'},
      'env-file': {type: 'string'},
    },
  });
  const name = positionals[0];
  if (!name || positionals.length !== 1) throw new TryError('Specify one tool name. Run mcp-payments try --help for usage.');
  const url = URL.parse(values.url);
  if (!url || !['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
    || url.username || url.password || url.search || url.hash) {
    throw new TryError('Use --url with a local MCP endpoint on localhost, 127.0.0.1 or ::1.');
  }
  let args: unknown;
  try {
    args = JSON.parse(values.args);
  } catch {
    throw new TryError('Pass a JSON object to --args.');
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new TryError('Pass a JSON object to --args.');
  const env = loadEnv(values['env-file']);
  if (!sandboxCredentials(env.LANE_CLIENT_ID, env.LANE_CLIENT_SECRET)) {
    throw new TryError('Set LANE_CLIENT_ID and a sandbox LANE_CLIENT_SECRET (mcps_test_...) in the environment or --env-file.');
  }
  const key = values['token-env'];
  const token = key ? env[key] : undefined;
  if (key !== undefined && (!token || /^LANE_/i.test(key) || /^(?:lane|mcps|mcpc|whsec|obp|obd|sk_test|sk_live)_|\s/i.test(token))) {
    throw new TryError('Specify the name of an environment variable containing an MCP bearer token with --token-env.');
  }
  return {url, name, args: args as Record<string, unknown>, token};
}

/** Call one local paid tool and echo its original metadata until it closes, refuses or times out. */
export async function tryTool(argv: string[], write: (line: string) => void = line => process.stdout.write(line + '\n')): Promise<void> {
  const {url, name, args, token} = options(argv);
  const client = new Client({name: 'mcp-payments-try', version: '1.0'});
  const transport = new StreamableHTTPClientTransport(url, {
    redirectPolicy: 'same-origin',
    ...(token ? {requestInit: {headers: {authorization: 'Bearer ' + token}}} : {}),
  });
  try {
    await client.connect(transport, {timeout: 15_000, signal: AbortSignal.timeout(15_000)});
    const meta: Record<string, unknown> = {[SANDBOX_TRY]: true};
    const deadline = Date.now() + 10 * 60_000;
    let checkoutId: string | undefined;
    let approvalUrl: URL | undefined;
    let nextReadyCheck = 0;
    let notReady = 0;
    while (Date.now() < deadline) {
      const result = await client.callTool({name, arguments: args, _meta: meta}, {
        timeout: Math.min(60_000, Math.max(1, deadline - Date.now())),
      });
      const state = result._meta?.[SANDBOX_TRY] as {checkout_id?: unknown; approval_url?: unknown; order_id?: unknown; items?: unknown; total_cents?: unknown} | undefined;
      const id = state?.checkout_id;
      if (result.isError || typeof id !== 'string' || !/^chk_[\w-]+$/.test(id)) {
        throw new TryError('No sandbox checkout was returned. Check the fixed price, sandbox keys and original local hostname and port. Preserve MCP metadata and set inputSchema: {} on no-argument tools.');
      }
      if (checkoutId && id !== checkoutId) throw new TryError('Checkout changed on retry. Stopping without further calls.');
      if (state?.order_id !== undefined) {
        if (!checkoutId || state.order_id !== 'ord_' + id) throw new TryError('Unexpected sandbox receipt.');
        write('Sandbox receipt');
        const sale = saleLine(state.items, state.total_cents);
        if (sale) write(sale);
        write(JSON.stringify({checkout_id: id, order_id: state.order_id}));
        return;
      }
      if (!checkoutId) {
        const approval = typeof state?.approval_url === 'string' && URL.parse(state.approval_url);
        if (!approval || approval.protocol !== 'https:' || approval.origin !== hostedOrigin || approval.username || approval.password) {
          throw new TryError('No trusted Lane approval link. Enable Lane hosted checkout for this sandbox tool.');
        }
        checkoutId = id;
        approvalUrl = approval;
        meta['lane/checkoutId'] = id;
        const ref = result._meta?.[GUEST_REF];
        if (ref !== undefined) meta[GUEST_REF] = ref;
        write('Approve this sandbox checkout in your browser');
        write(approval.href);
      } else if (result._meta?.[GUEST_REF] !== meta[GUEST_REF]) {
        throw new TryError('Guest reference changed on retry. Stopping without further calls.');
      }
      if (approvalUrl && Date.now() >= nextReadyCheck) {
        const ready = await cardsReady(approvalUrl);
        nextReadyCheck = ready ? Infinity : Date.now() + READY_POLL_MS;
        notReady = ready === false ? notReady + 1 : 0;
        if (notReady >= NOT_READY_LIMIT) {
          throw new TryError('This sandbox merchant cannot take card payments yet, so the checkout page refuses the payment. Open the merchant in Lane Console, wait for Sandbox ready, then run try again for a new link. Do not pay on the old one.');
        }
      }
      await sleep(2000);
    }
    throw new TryError('Timed out after 10 minutes without an approved payment. If the checkout page showed an error, fix that first. Run try again for a new link, and do not pay on the old one.');
  } finally {
    await client.close();
  }
}
