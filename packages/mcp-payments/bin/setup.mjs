/** @file One-time local credential delivery for the Lane sandbox. */
import {spawnSync} from 'node:child_process';
import {
  accessSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdtempSync,
  openSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {parseArgs, parseEnv} from 'node:util';
import origins from './setup-origins.json' with {type: 'json'};

const draftEndpoint = origins.apiOrigin + '/api/public/onboarding/draft';
const envNames = new Set(['.env', '.env.local', '.env.development', '.env.development.local', '.env.test', '.env.sandbox', '.dev.vars']);
const alreadyConfigured = 'Lane credentials already exist. Reuse the existing sandbox keys or select a separate local environment.';

/** Only errors with locally authored messages may reach stderr. */
export class SetupError extends Error {}

function checkIgnore(cwd, file) {
  const git = (...args) => spawnSync('git', args, {cwd, timeout: 5000, encoding: 'utf8', env: {...process.env, LC_ALL: 'C'}});
  const repo = git('rev-parse', '--is-inside-work-tree');
  if (repo.status === 128 && repo.stderr.includes('not a git repository')) return;
  if (repo.stdout?.trim() !== 'true' || git('check-ignore', '--quiet', '--', file).status !== 0) {
    throw new SetupError('Choose an untracked, git-ignored env file in the server directory before running setup.');
  }
}

// Check before creating the draft, before each one-time poll and immediately before the atomic rename.
function readLocal(cwd, file) {
  const path = join(cwd, file);
  let fd;
  try {
    fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw new SetupError('Choose a writable regular local env file without links.');
  }
  try {
    const current = fstatSync(fd);
    if (!current.isFile() || current.nlink !== 1) throw new SetupError('Choose a regular local env file without links.');
    const text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(readFileSync(fd));
    const parsed = parseEnv(text);
    if (parsed.LANE_CLIENT_ID !== undefined || parsed.LANE_CLIENT_SECRET !== undefined
      || /^\s*(?:export\s+)?LANE_CLIENT_(?:ID|SECRET)\s*=/m.test(text)) {
      throw new SetupError(alreadyConfigured);
    }
    return text;
  } finally {
    closeSync(fd);
  }
}

function install(cwd, file, credentials) {
  const invalid = 'Lane did not return a valid pair of sandbox credentials. Nothing was written.';
  const match = /^LANE_CLIENT_ID=mcpc_([0-9a-f]{32})\r?\nLANE_CLIENT_SECRET=mcps_test_([\w-]{43})\r?\n?$/.exec(credentials);
  if (!match) throw new SetupError(invalid);
  const id = Buffer.from(match[1], 'hex');
  const secret = Buffer.from(match[2], 'base64url');
  if (id.length !== 16 || secret.length !== 32 || secret.toString('base64url') !== match[2]) throw new SetupError(invalid);
  const clientId = 'mcpc_' + id.toString('hex');
  const clientSecret = 'mcps_test_' + secret.toString('base64url');
  checkIgnore(cwd, file);
  const previous = readLocal(cwd, file);
  const prefix = previous ?? '';
  const newline = prefix.includes('\r\n') ? '\r\n' : '\n';
  const merged = prefix + (prefix && !prefix.endsWith('\n') ? newline : '')
    + 'LANE_CLIENT_ID=' + clientId + newline + 'LANE_CLIENT_SECRET=' + clientSecret + newline;
  const parsed = parseEnv(merged);
  if (parsed.LANE_CLIENT_ID !== clientId || parsed.LANE_CLIENT_SECRET !== clientSecret) {
    throw new SetupError('Check the syntax of the env file. Nothing was written.');
  }
  const dir = mkdtempSync(join(cwd, '.lane-'));
  const temp = join(dir, '.env');
  const ignore = join(dir, '.gitignore');
  try {
    // Keep both the temporary credentials and the ignore file out of concurrent Git operations.
    writeFileSync(ignore, '*\n', {mode: 0o600, flag: 'wx', flush: true});
    writeFileSync(temp, merged, {mode: 0o600, flag: 'wx', flush: true});
    const path = join(cwd, file);
    if (previous === undefined) {
      linkSync(temp, path); // Atomic create that cannot replace an intervening file.
    } else {
      if (readLocal(cwd, file) !== previous) throw new SetupError('The env file changed. Nothing was replaced.');
      renameSync(temp, path);
    }
  } finally {
    if (lstatSync(temp, {throwIfNoEntry: false})) unlinkSync(temp);
    if (lstatSync(ignore, {throwIfNoEntry: false})) unlinkSync(ignore);
    rmdirSync(dir);
  }
}

export async function setup(argv, {cwd = process.cwd(), fetchImpl = fetch, wait = sleep} = {}) {
  const {values} = parseArgs({args: argv, options: {organization: {type: 'string'}, 'env-file': {type: 'string'}}});
  const file = values['env-file'] ?? '.env';
  const organization = values.organization?.trim();
  if (!organization) throw new SetupError('Pass the project name with --organization NAME.');
  if (!envNames.has(file)) throw new SetupError('Choose a local file such as .env, .env.local or .dev.vars in the current directory.');
  if (process.env.LANE_CLIENT_ID !== undefined || process.env.LANE_CLIENT_SECRET !== undefined) throw new SetupError(alreadyConfigured);
  checkIgnore(cwd, file);
  accessSync(cwd, constants.W_OK);
  readLocal(cwd, file);

  const created = await fetchImpl(draftEndpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({organization, products: ['acceptance']}),
  });
  if (created.status !== 201) throw new SetupError('Lane could not create a sandbox draft. Check the project name and retry.');
  const {draftId, claimUrl, pollToken, pollIntervalSeconds, expiresAt} = (await created.json()).data;
  const expiry = Date.parse(expiresAt);
  if (!/^obd_[\w-]{16,64}$/.test(draftId) || !/^obp_[\w-]{24,128}$/.test(pollToken)
    || claimUrl !== origins.consoleOrigin + '/onboarding?draft=' + draftId
    || !Number.isSafeInteger(pollIntervalSeconds) || pollIntervalSeconds < 1 || pollIntervalSeconds > 60
    || !Number.isFinite(expiry)) {
    throw new SetupError('Lane returned an invalid sandbox draft. Nothing was written.');
  }
  let shown = false;
  while (Date.now() < expiry) {
    checkIgnore(cwd, file);
    readLocal(cwd, file);
    const response = await fetchImpl(draftEndpoint + '/' + draftId + '?format=env', {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: {authorization: 'Bearer ' + pollToken},
    });
    if (response.status === 202) {
      if (!shown) {
        console.log(claimUrl);
        shown = true;
      }
      await wait(Math.min(pollIntervalSeconds * 1000, Math.max(0, expiry - Date.now())));
      continue;
    }
    if (response.status === 410) throw new SetupError('The sandbox credentials have already been delivered. Check the original setup.');
    if (response.status === 404) break;
    if (response.status !== 200) throw new SetupError('Lane could not deliver sandbox credentials. Nothing was written.');
    if (/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) {
      throw new SetupError('This Lane API does not support local sandbox setup yet. Use Lane Console with a public HTTPS server or retry after the API update. Nothing was written.');
    }
    install(cwd, file, await response.text());
    console.log('Saved sandbox credentials in ' + file + '.');
    return;
  }
  throw new SetupError('The setup link expired. Run setup again.');
}
