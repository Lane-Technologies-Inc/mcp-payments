import {execFileSync} from 'node:child_process';
import {existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {setup} from './setup.mjs';

vi.mock('node:fs', {spy: true});

const argv = ['--organization', 'Reports'];
const endpoint = 'https://api.getonlane.com/api/public/onboarding/draft';
const draftId = 'obd_123456789abcdefghijkl';
const pollToken = 'obp_123456789abcdefghijklmnopq';
const claimUrl = 'https://console.getonlane.com/onboarding?draft=' + draftId;
const credentials = 'LANE_CLIENT_ID=mcpc_' + 'ab'.repeat(16) + '\nLANE_CLIENT_SECRET=mcps_test_' + Buffer.alloc(32, 19).toString('base64url') + '\n';
function draft(overrides = {}) {
  return Response.json({data: {draftId, pollToken, claimUrl, pollIntervalSeconds: 3, expiresAt: new Date(Date.now() + 60_000), ...overrides}}, {status: 201});
}

describe('setup', () => {
  let cwd: string;
  let file: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'payments-setup-'));
    file = join(cwd, '.env');
    execFileSync('git', ['init', '--quiet'], {cwd});
    writeFileSync(join(cwd, '.gitignore'), '.env\n.dev.vars\n');
    vi.stubEnv('LANE_CLIENT_ID', undefined);
    vi.stubEnv('LANE_CLIENT_SECRET', undefined);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    rmSync(cwd, {recursive: true});
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('posts only organization and acceptance, polls with a private token and atomically merges the delivered pair', async () => {
    writeFileSync(file, '# Keep this\nPORT=4200');
    const oldInode = statSync(file).ino;
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(draft()).mockResolvedValueOnce(new Response(null, {status: 202}))
      .mockResolvedValueOnce(new Response(credentials));
    const wait = vi.fn(async () => {});
    await setup(argv, {cwd, fetchImpl, wait});
    expect(fetchImpl).toHaveBeenNthCalledWith(1, endpoint, expect.objectContaining({
      method: 'POST', redirect: 'error', body: JSON.stringify({organization: 'Reports', products: ['acceptance']}),
    }));
    for (const index of [2, 3]) {
      expect(fetchImpl).toHaveBeenNthCalledWith(index, endpoint + '/' + draftId + '?format=env', expect.objectContaining({
        method: 'GET', redirect: 'error', headers: {authorization: 'Bearer ' + pollToken},
      }));
    }
    expect(wait).toHaveBeenCalledWith(3000);
    expect(readFileSync(file, 'utf8')).toBe('# Keep this\nPORT=4200\n' + credentials);
    expect(statSync(file).ino).not.toBe(oldInode);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(vi.mocked(console.log).mock.calls).toEqual([[claimUrl], ['Saved sandbox credentials in .env.']]);
    expect(readdirSync(cwd)).toEqual(['.env', '.git', '.gitignore']);
  });

  it('creates a private file when the merchant chooses .dev.vars', async () => {
    // A root-only ignore rule does not cover a nested temporary file.
    writeFileSync(join(cwd, '.gitignore'), '/.dev.vars\n');
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const staged = vi.fn();
    vi.mocked(writeFileSync).mockImplementation((path, data, options) => {
      if (String(path).endsWith('/.env')) {
        execFileSync('git', ['check-ignore', '--quiet', '--', String(path)], {cwd});
        staged();
      }
      fs.writeFileSync(path, data, options);
    });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(draft()).mockResolvedValueOnce(new Response(credentials));
    await setup([...argv, '--env-file', '.dev.vars'], {cwd, fetchImpl});
    expect(staged).toHaveBeenCalledOnce();
    vi.mocked(writeFileSync).mockReset();
    const path = join(cwd, '.dev.vars');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, 'utf8')).toBe(credentials);
    expect(existsSync(file)).toBe(false);
  });

  it('rejects unsafe paths, links, tracked files and existing credentials before creating a draft', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    for (const path of ['../.env', '/tmp/.env', 'README.md', '.env.example', '.env.local']) {
      await expect(setup([...argv, '--env-file', path], {cwd, fetchImpl})).rejects.toThrow();
    }
    vi.stubEnv('LANE_CLIENT_SECRET', 'mcps_live_private');
    await expect(setup(argv, {cwd, fetchImpl})).rejects.toThrow(/already exist/);
    vi.stubEnv('LANE_CLIENT_SECRET', undefined);
    symlinkSync('.gitignore', file);
    await expect(setup(argv, {cwd, fetchImpl})).rejects.toThrow(/without links/);
    rmSync(file);
    linkSync(join(cwd, '.gitignore'), file);
    await expect(setup(argv, {cwd, fetchImpl})).rejects.toThrow(/without links/);
    rmSync(file);
    for (const value of ['export LANE_CLIENT_SECRET=mcps_live_private', 'LANE_CLIENT_ID=mcpc_local', credentials]) {
      writeFileSync(file, value);
      await expect(setup(argv, {cwd, fetchImpl})).rejects.toThrow(/already exist/);
      expect(readFileSync(file, 'utf8')).toBe(value);
    }
    writeFileSync(file, 'PORT=8080');
    execFileSync('git', ['add', '--force', '.env'], {cwd});
    await expect(setup(argv, {cwd, fetchImpl})).rejects.toThrow(/git-ignored/);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalled();
  });

  it('stops before the next one-time poll when the target is no longer ignored', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(draft()).mockResolvedValueOnce(new Response(null, {status: 202}))
      .mockResolvedValueOnce(new Response(credentials));
    const wait = async () => writeFileSync(join(cwd, '.gitignore'), '');
    await expect(setup(argv, {cwd, fetchImpl, wait})).rejects.toThrow(/git-ignored/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(existsSync(file)).toBe(false);
  });

  it('rejects untrusted claim links without printing or polling', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(draft({claimUrl: 'https://example.org/' + pollToken}));
    await expect(setup(argv, {cwd, fetchImpl})).rejects.toThrow(/invalid sandbox draft/);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(console.log).not.toHaveBeenCalled();
  });

  it('withholds the claim link if the API only supports registered public servers', async () => {
    const pending = Response.json({data: {status: 'pending', pollIntervalSeconds: 3}, error: null});
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(draft()).mockResolvedValueOnce(pending);
    await expect(setup(argv, {cwd, fetchImpl})).rejects.toThrow(/public HTTPS server/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(console.log).not.toHaveBeenCalled();
    expect(existsSync(file)).toBe(false);
  });

  it.each([410, 404, 401, 500])('stops on poll status %d and never prints response text', async status => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(draft()).mockResolvedValueOnce(new Response(pollToken, {status}));
    await expect(setup(argv, {cwd, fetchImpl})).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(existsSync(file)).toBe(false);
    expect(console.log).not.toHaveBeenCalled();
  });

  it('refuses live credentials or extra environment fields and detects credentials added while waiting', async () => {
    for (const data of [credentials.replace('mcps_test_', 'mcps_live_'), credentials + 'OTHER=bad', credentials.slice(0, -2), credentials.replace(/.\n$/, 'B\n')]) {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(draft()).mockResolvedValueOnce(new Response(data));
      await expect(setup(argv, {cwd, fetchImpl})).rejects.toThrow(/valid pair/);
      expect(existsSync(file)).toBe(false);
    }
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(draft()).mockResolvedValueOnce(new Response(null, {status: 202}));
    await expect(setup(argv, {cwd, fetchImpl, wait: async () => writeFileSync(file, credentials)})).rejects.toThrow(/already exist/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(readFileSync(file, 'utf8')).toBe(credentials);
  });
});
