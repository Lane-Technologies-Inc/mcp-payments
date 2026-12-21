import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, expect, it} from 'vitest';
import {
  formatForwardSyncCommitMessage,
  shouldForwardSyncCommit,
  stageFromMonorepo,
  stageWorkspaceFromMonorepo,
  verifyStagedTreeHygiene,
} from './sync-from-monorepo.mjs';
import {
  mirrorCommitsToMonorepo,
  shouldMirrorPublicCommit,
  stampPatchWithTrailer,
} from './mirror-to-monorepo.mjs';

function git(cwd: string, args: string[], env?: Record<string, string>): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {...process.env, ...env},
  }).trim();
}

function initTempGitRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test Maintainer']);
  git(dir, ['config', 'user.email', 'maintainer@example.com']);
  return dir;
}

describe('Bidirectional monorepo <-> public repo sync & patching', () => {
  it('allows only the public auth recipe literals and checks adjacent internal references', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lane-auth-recipe-'));
    try {
      mkdirSync(join(dir, 'src'));
      const file = join(dir, 'src/doctor-scan.ts');
      const recipe = "deps.some(d => d.startsWith('@supabase/')) ? 'supabase' : null";
      writeFileSync(file, recipe);
      expect(verifyStagedTreeHygiene(dir).ok).toBe(true);
      writeFileSync(file, recipe + ' // internal.supabase.example');
      expect(verifyStagedTreeHygiene(dir).ok).toBe(false);
      writeFileSync(file, recipe + ' // @lane/internal');
      expect(verifyStagedTreeHygiene(dir).ok).toBe(false);
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it('stages packages/mcp-payments cleanly from a monorepo via git archive and enforces internal-leak hygiene', () => {
    const monorepo = initTempGitRepo('lane-mono-stage-');
    const outClean = mkdtempSync(join(tmpdir(), 'lane-staged-clean-'));
    const outDirty = mkdtempSync(join(tmpdir(), 'lane-staged-dirty-'));
    try {
      mkdirSync(join(monorepo, 'packages/mcp-payments/src/lib'), {recursive: true});
      mkdirSync(join(monorepo, 'packages/mcp-payments/.github/workflows'), {recursive: true});
      mkdirSync(join(monorepo, 'apps/unrelated-app'), {recursive: true});
      writeFileSync(join(monorepo, 'apps/unrelated-app/secret.txt'), 'private monorepo code');
      writeFileSync(
        join(monorepo, 'packages/mcp-payments/.github/workflows/ci.yml'),
        'name: CI\non: push\npermissions:\n  contents: read\njobs: {}\n',
      );
      writeFileSync(
        join(monorepo, 'packages/mcp-payments/.github/workflows/release.yml'),
        'name: Release\non: workflow_dispatch\npermissions:\n  contents: read\njobs: {}\n',
      );
      writeFileSync(
        join(monorepo, 'packages/mcp-payments/package.json'),
        JSON.stringify({name: '@getonlane/mcp-payments', version: '0.1.0'}, null, 2),
      );
      writeFileSync(
        join(monorepo, 'packages/mcp-payments/src/definitions.ts'),
        "export const LANE_USER_AGENT = 'lane-mcp-payments/0.1.0';\n",
      );
      writeFileSync(join(monorepo, 'packages/mcp-payments/turbo.json'), '{"tasks":{}}\n');

      git(monorepo, ['add', '-A']);
      git(monorepo, ['commit', '-m', 'feat: initial mcp-payments package']);

      const staged = stageFromMonorepo({
        sourceRepo: monorepo,
        subdir: 'packages/mcp-payments',
        outDir: outClean,
      });
      expect(staged.hygiene.ok).toBe(true);
      expect(existsSync(join(outClean, 'package.json'))).toBe(true);
      expect(existsSync(join(outClean, '.github/workflows/ci.yml'))).toBe(true);
      expect(existsSync(join(outClean, '.github/workflows/release.yml'))).toBe(true);
      expect(existsSync(join(outClean, 'turbo.json'))).toBe(false);
      expect(existsSync(join(outClean, 'apps/unrelated-app/secret.txt'))).toBe(false);

      const badMarker = ['lane', '-note: internal comment'].join('');
      writeFileSync(
        join(monorepo, 'packages/mcp-payments/src/lib/leak.ts'),
        `// ${badMarker}\nexport const BAD = 'https://api-staging.getonlane.com';\nexport const INTERNAL_SCOPE = '@lane/internal';\n`,
      );
      git(monorepo, ['add', '-A']);
      git(monorepo, ['commit', '-m', 'chore: add leaked marker']);

      expect(() =>
        stageFromMonorepo({
          sourceRepo: monorepo,
          subdir: 'packages/mcp-payments',
          outDir: outDirty,
        }),
      ).toThrow(/failed public hygiene gate/i);

      const check = verifyStagedTreeHygiene(outDirty);
      expect(check.ok).toBe(false);
      expect(check.findings.length).toBeGreaterThanOrEqual(3);

      mkdirSync(join(outClean, 'scripts/internal'), {recursive: true});
      writeFileSync(join(outClean, 'scripts/internal/secret-tool.sh'), '#!/bin/sh\necho hi\n');
      writeFileSync(join(outClean, '.github/workflows/leak.yml'), 'name: Leak\nenv:\n  URL: https://api-staging.getonlane.com\n');
      mkdirSync(join(outClean, 'tests'), {recursive: true});
      writeFileSync(join(outClean, 'tests/leak.test.ts'), "export const BAD = '@lane/internal';\n");
      const tightened = verifyStagedTreeHygiene(outClean);
      expect(tightened.ok).toBe(false);
      expect(tightened.findings.some((f) => f.includes('scripts/internal/secret-tool.sh'))).toBe(true);
      expect(tightened.findings.some((f) => f.includes('.github/workflows/leak.yml'))).toBe(true);
      expect(tightened.findings.some((f) => f.includes('tests/leak.test.ts'))).toBe(true);
    } finally {
      rmSync(monorepo, {recursive: true, force: true});
      rmSync(outClean, {recursive: true, force: true});
      rmSync(outDirty, {recursive: true, force: true});
    }
  });

  it('prevents infinite ping-pong loops between forward monorepo sync and reverse public mirror', () => {
    const forwardMsg = formatForwardSyncCommitMessage('abc123456789', 'feat: update checkout');
    expect(shouldMirrorPublicCommit(forwardMsg)).toBe(false);
    expect(shouldForwardSyncCommit(forwardMsg)).toBe(true);

    const samplePatch = 'From: A\nSubject: [PATCH] feat: stripe\n\nBody\n---\n file.ts | 1 +\n';
    const stamped = stampPatchWithTrailer(samplePatch, 'Lane-Technologies-Inc/mcp-payments', 'deadbeef');
    expect(stamped).toContain('Mirrored-From-Public: Lane-Technologies-Inc/mcp-payments@deadbeef');
    expect(shouldForwardSyncCommit(stamped)).toBe(false);
    expect(shouldMirrorPublicCommit('feat: community PR adding PartnerWallet')).toBe(true);
  });

  it('patches merged community commits from public repo back into monorepo packages/mcp-payments while skipping synced commits and excluded workflows', () => {
    const publicRepo = initTempGitRepo('lane-pub-mirror-');
    const monorepo = initTempGitRepo('lane-mono-target-');
    const patchDir = mkdtempSync(join(tmpdir(), 'lane-patches-'));
    try {
      // Seed identical base file in public repo root and monorepo packages/mcp-payments/
      mkdirSync(join(publicRepo, 'src/providers'), {recursive: true});
      writeFileSync(join(publicRepo, 'src/providers/index.ts'), 'export const VERSION = 1;\n');
      git(publicRepo, ['add', '-A']);
      git(publicRepo, ['commit', '-m', 'chore: initial base']);
      const basePublicSha = git(publicRepo, ['rev-parse', 'HEAD']);

      mkdirSync(join(monorepo, 'packages/mcp-payments/src/providers'), {recursive: true});
      mkdirSync(join(monorepo, 'apps/api'), {recursive: true});
      writeFileSync(join(monorepo, 'packages/mcp-payments/src/providers/index.ts'), 'export const VERSION = 1;\n');
      writeFileSync(join(monorepo, 'apps/api/index.ts'), 'export const API = true;\n');
      git(monorepo, ['add', '-A']);
      git(monorepo, ['commit', '-m', 'chore: monorepo base']);

      // Commit 1 in public repo: synced FROM monorepo -> MUST be skipped by reverse mirror!
      writeFileSync(join(publicRepo, 'README.md'), '# Synced from monorepo\n');
      git(publicRepo, ['add', '-A']);
      git(publicRepo, ['commit', '-m', formatForwardSyncCommitMessage('mono999', 'chore(sync): from monorepo')]);

      // Commit 2 in public repo: external contributor adds a new community provider + touches excluded mirror workflow!
      mkdirSync(join(publicRepo, '.github/workflows'), {recursive: true});
      writeFileSync(join(publicRepo, '.github/workflows/mirror-to-monorepo.yml'), 'name: Mirror\n');
      writeFileSync(
        join(publicRepo, 'src/providers/partner-wallet.ts'),
        'export class PartnerWallet {}\n',
      );
      writeFileSync(
        join(publicRepo, 'src/providers/index.ts'),
        "export const VERSION = 1;\nexport {PartnerWallet} from './partner-wallet.js';\n",
      );
      git(publicRepo, ['add', '-A']);
      git(
        publicRepo,
        ['commit', '-m', 'feat(providers): add PartnerWallet community drop-in'],
        {
          GIT_AUTHOR_NAME: 'External Contributor',
          GIT_AUTHOR_EMAIL: 'contrib@partner.dev',
        },
      );
      const headPublicSha = git(publicRepo, ['rev-parse', 'HEAD']);

      // Run reverse mirror!
      const res = mirrorCommitsToMonorepo({
        publicRepoDir: publicRepo,
        monorepoDir: monorepo,
        rangeSpec: `${basePublicSha}..${headPublicSha}`,
        subdir: 'packages/mcp-payments',
        publicRepoSlug: 'Lane-Technologies-Inc/mcp-payments',
        patchOutDir: patchDir,
      });

      expect(res.status).toBe('applied');
      expect(res.skipped).toHaveLength(1);
      expect(res.skipped[0]?.reason).toBe('loop-prevention-marker');
      expect(res.applied).toHaveLength(1);
      expect(res.applied[0]?.subject).toBe('feat(providers): add PartnerWallet community drop-in');

      // Verify patched files landed inside packages/mcp-payments/ ONLY, preserving unrelated apps/api/
      expect(existsSync(join(monorepo, 'packages/mcp-payments/src/providers/partner-wallet.ts'))).toBe(true);
      expect(readFileSync(join(monorepo, 'packages/mcp-payments/src/providers/index.ts'), 'utf8')).toContain(
        'PartnerWallet',
      );
      // Excluded public-only workflow MUST NOT be copied into monorepo
      expect(
        existsSync(join(monorepo, 'packages/mcp-payments/.github/workflows/mirror-to-monorepo.yml')),
      ).toBe(false);
      // Unrelated monorepo file untouched
      expect(readFileSync(join(monorepo, 'apps/api/index.ts'), 'utf8')).toBe('export const API = true;\n');

      // Verify author preservation & anti-loop Mirrored-From-Public trailer
      const monoAuthor = git(monorepo, ['show', '-s', '--format=%an <%ae>', 'HEAD']);
      const monoBody = git(monorepo, ['show', '-s', '--format=%B', 'HEAD']);
      expect(monoAuthor).toBe('External Contributor <contrib@partner.dev>');
      expect(monoBody).toContain(`Mirrored-From-Public: Lane-Technologies-Inc/mcp-payments@${headPublicSha}`);
      expect(shouldForwardSyncCommit(monoBody)).toBe(false);
    } finally {
      rmSync(publicRepo, {recursive: true, force: true});
      rmSync(monorepo, {recursive: true, force: true});
      rmSync(patchDir, {recursive: true, force: true});
    }
  });

  it('aborts cleanly and preserves .patch files when a 3-way conflict occurs in the monorepo', () => {
    const publicRepo = initTempGitRepo('lane-pub-conflict-');
    const monorepo = initTempGitRepo('lane-mono-conflict-');
    const patchDir = mkdtempSync(join(tmpdir(), 'lane-conflict-patches-'));
    try {
      writeFileSync(join(publicRepo, 'index.ts'), 'export const A = 1;\n');
      git(publicRepo, ['add', '-A']);
      git(publicRepo, ['commit', '-m', 'base']);
      const baseSha = git(publicRepo, ['rev-parse', 'HEAD']);

      mkdirSync(join(monorepo, 'packages/mcp-payments'), {recursive: true});
      writeFileSync(join(monorepo, 'packages/mcp-payments/index.ts'), 'export const A = 999;\n');
      git(monorepo, ['add', '-A']);
      git(monorepo, ['commit', '-m', 'divergent monorepo edit']);

      writeFileSync(join(publicRepo, 'index.ts'), 'export const A = 2;\n');
      git(publicRepo, ['add', '-A']);
      git(publicRepo, ['commit', '-m', 'feat: conflicting public change']);
      const headSha = git(publicRepo, ['rev-parse', 'HEAD']);

      const res = mirrorCommitsToMonorepo({
        publicRepoDir: publicRepo,
        monorepoDir: monorepo,
        rangeSpec: `${baseSha}..${headSha}`,
        subdir: 'packages/mcp-payments',
        patchOutDir: patchDir,
      });

      expect(res.status).toBe('conflict');
      expect(res.patchFiles.length).toBe(1);
      expect(existsSync(res.patchFiles[0]!)).toBe(true);
      // Working tree in monorepo is left cleanly aborted (not stuck mid-am!)
      expect(git(monorepo, ['status', '--porcelain'])).toBe('');
    } finally {
      rmSync(publicRepo, {recursive: true, force: true});
      rmSync(monorepo, {recursive: true, force: true});
      rmSync(patchDir, {recursive: true, force: true});
    }
  });

  it('returns noop cleanly on an empty commit range and rejects flag-like rangeSpec values', () => {
    const publicRepo = initTempGitRepo('lane-pub-empty-');
    const monorepo = initTempGitRepo('lane-mono-empty-');
    try {
      writeFileSync(join(publicRepo, 'index.ts'), 'export const A = 1;\n');
      git(publicRepo, ['add', '-A']);
      git(publicRepo, ['commit', '-m', 'base']);
      const headSha = git(publicRepo, ['rev-parse', 'HEAD']);

      const noop = mirrorCommitsToMonorepo({
        publicRepoDir: publicRepo,
        monorepoDir: monorepo,
        rangeSpec: `${headSha}..${headSha}`,
        subdir: 'packages/mcp-payments',
      });
      expect(noop).toEqual({
        status: 'noop',
        applied: [],
        skipped: [],
        patchFiles: [],
        branch: null,
      });

      expect(() =>
        mirrorCommitsToMonorepo({
          publicRepoDir: publicRepo,
          monorepoDir: monorepo,
          rangeSpec: '--all',
          subdir: 'packages/mcp-payments',
        }),
      ).toThrow(/invalid git rangeSpec/);
    } finally {
      rmSync(publicRepo, {recursive: true, force: true});
      rmSync(monorepo, {recursive: true, force: true});
    }
  });

  it('stages both packages/mcp-payments and packages/mcp-payments-proto into a 2-package workspace with root workflows, examples, templates, and scripts', () => {
    const monorepo = initTempGitRepo('lane-mono-ws-');
    const outDir = mkdtempSync(join(tmpdir(), 'lane-staged-ws-'));
    try {
      mkdirSync(join(monorepo, 'packages/mcp-payments/src/transport'), {recursive: true});
      mkdirSync(join(monorepo, 'packages/mcp-payments/bin'), {recursive: true});
      mkdirSync(join(monorepo, 'packages/mcp-payments/examples/paid-tool/src'), {recursive: true});
      mkdirSync(join(monorepo, 'packages/mcp-payments/templates/nda-draft/src'), {recursive: true});
      mkdirSync(join(monorepo, 'packages/mcp-payments/.github/workflows'), {recursive: true});
      mkdirSync(join(monorepo, 'packages/mcp-payments/.github/scripts'), {recursive: true});
      mkdirSync(join(monorepo, 'packages/mcp-payments-proto/proto'), {recursive: true});
      mkdirSync(join(monorepo, 'packages/mcp-payments-proto/src'), {recursive: true});
      mkdirSync(join(monorepo, 'packages/mcp-payments-proto/.github/scripts'), {recursive: true});
      mkdirSync(join(monorepo, 'apps/internal'), {recursive: true});
      writeFileSync(join(monorepo, 'apps/internal/private.txt'), 'private');
      writeFileSync(
        join(monorepo, 'packages/mcp-payments/.github/workflows/ci.yml'),
        'name: CI\non: push\npermissions:\n  contents: read\njobs: {}\n',
      );
      writeFileSync(join(monorepo, 'packages/mcp-payments/.github/release.yml'), 'changelog:\n  categories: []\n');
      writeFileSync(join(monorepo, 'packages/mcp-payments/.github/scripts/helper.mjs'), 'export const OK = true;\n');
      writeFileSync(join(monorepo, 'packages/mcp-payments-proto/.github/scripts/proto-check.mjs'), 'export const PROTO = true;\n');
      writeFileSync(join(monorepo, 'packages/mcp-payments/examples/README.md'), '# Examples\n');
      writeFileSync(
        join(monorepo, 'packages/mcp-payments/examples/paid-tool/src/server.test.ts'),
        "import {X} from '../../../src/index.js';\nimport {Y} from '../../../fixtures/f.js';\nexport {X, Y};\n",
      );
      writeFileSync(join(monorepo, 'packages/mcp-payments/templates/README.md'), '# Templates\n');
      writeFileSync(
        join(monorepo, 'packages/mcp-payments/templates/nda-draft/src/server.ts'),
        "import {createLanePayments} from '@getonlane/mcp-payments';\nexport {createLanePayments};\n",
      );
      writeFileSync(
        join(monorepo, 'packages/mcp-payments/src/transport/auth.test.ts'),
        "import {createCustomProcessor} from '../../examples/custom-processor/src/server.js';\nexport {createCustomProcessor};\n",
      );
      writeFileSync(
        join(monorepo, 'packages/mcp-payments/bin/mcp-payments-conformance.test.ts'),
        "import {createCustomProcessor} from '../examples/custom-processor/src/server.js';\nexport {createCustomProcessor};\n",
      );
      writeFileSync(
        join(monorepo, 'packages/mcp-payments/package.json'),
        JSON.stringify(
          {
            name: '@getonlane/mcp-payments',
            version: '0.1.0',
            scripts: {
              dev: 'node examples/paid-tool/run-dev.mjs',
              typecheck: 'tsc --noEmit && tsc -p tsconfig.examples.json --noEmit',
              'version:bump': 'node .github/scripts/bump-version.mjs',
            },
            dependencies: {'@getonlane/mcp-payments-proto': 'workspace:*'},
            optionalDependencies: {typescript: '5.9.3'},
          },
          null,
          2,
        ),
      );
      writeFileSync(
        join(monorepo, 'packages/mcp-payments/tsconfig.json'),
        JSON.stringify(
          {
            compilerOptions: {rootDir: '.'},
            include: ['src', '.github/scripts/**/*.test.ts', 'templates/**/*.test.ts'],
          },
          null,
          2,
        ),
      );
      writeFileSync(
        join(monorepo, 'packages/mcp-payments/src/definitions.ts'),
        "export const LANE_USER_AGENT = 'lane-mcp-payments/0.1.0';\n",
      );
      writeFileSync(join(monorepo, 'packages/mcp-payments/README.md'), '# SDK\n');
      writeFileSync(join(monorepo, 'packages/mcp-payments/PROVIDERS.md'), '# Registry\n');
      writeFileSync(join(monorepo, 'packages/mcp-payments/LICENSE'), 'MIT\n');
      writeFileSync(join(monorepo, 'packages/mcp-payments/CLAUDE.md'), '# CLAUDE\n');
      writeFileSync(join(monorepo, 'packages/mcp-payments/tsconfig.examples.json'), '{}\n');
      writeFileSync(join(monorepo, 'packages/mcp-payments/turbo.json'), '{"tasks":{}}\n');
      writeFileSync(
        join(monorepo, 'packages/mcp-payments-proto/package.json'),
        JSON.stringify(
          {
            name: '@getonlane/mcp-payments-proto',
            version: '0.1.0',
            scripts: {'proto:check': 'node .github/scripts/proto-check.mjs'},
          },
          null,
          2,
        ),
      );
      writeFileSync(join(monorepo, 'packages/mcp-payments-proto/README.md'), '# Proto\n');
      writeFileSync(join(monorepo, 'packages/mcp-payments-proto/LICENSE'), 'MIT\n');
      writeFileSync(join(monorepo, 'packages/mcp-payments-proto/proto/sample.proto'), 'syntax = "proto3";\n');

      git(monorepo, ['add', '-A']);
      git(monorepo, ['commit', '-m', 'feat: seed 2-package workspace']);

      const staged = stageWorkspaceFromMonorepo({
        sourceRepo: monorepo,
        outDir,
      });

      expect(staged.hygiene.ok).toBe(true);
      expect(existsSync(join(outDir, 'pnpm-workspace.yaml'))).toBe(true);
      expect(existsSync(join(outDir, 'package.json'))).toBe(true);
      expect(existsSync(join(outDir, 'README.md'))).toBe(true);
      expect(existsSync(join(outDir, 'PROVIDERS.md'))).toBe(true);
      expect(existsSync(join(outDir, 'LICENSE'))).toBe(true);
      expect(existsSync(join(outDir, 'CLAUDE.md'))).toBe(true);
      expect(existsSync(join(outDir, 'tsconfig.examples.json'))).toBe(true);
      expect(existsSync(join(outDir, 'examples/README.md'))).toBe(true);
      expect(existsSync(join(outDir, 'templates/README.md'))).toBe(true);
      expect(existsSync(join(outDir, '.github/workflows/ci.yml'))).toBe(true);
      expect(existsSync(join(outDir, '.github/release.yml'))).toBe(true);
      expect(existsSync(join(outDir, '.github/scripts/helper.mjs'))).toBe(true);
      expect(existsSync(join(outDir, '.github/scripts/proto-check.mjs'))).toBe(true);
      expect(existsSync(join(outDir, 'packages/mcp-payments/.github'))).toBe(false);
      expect(existsSync(join(outDir, 'packages/mcp-payments-proto/.github'))).toBe(false);
      expect(existsSync(join(outDir, 'packages/mcp-payments/examples'))).toBe(false);
      expect(existsSync(join(outDir, 'packages/mcp-payments/templates'))).toBe(false);
      expect(existsSync(join(outDir, 'packages/mcp-payments/README.md'))).toBe(false);
      expect(existsSync(join(outDir, 'packages/mcp-payments/PROVIDERS.md'))).toBe(false);
      expect(existsSync(join(outDir, 'packages/mcp-payments/LICENSE'))).toBe(false);
      expect(existsSync(join(outDir, 'packages/mcp-payments-proto/README.md'))).toBe(false);
      expect(existsSync(join(outDir, 'packages/mcp-payments-proto/LICENSE'))).toBe(false);
      expect(existsSync(join(outDir, 'packages/mcp-payments/CLAUDE.md'))).toBe(false);
      expect(existsSync(join(outDir, 'packages/mcp-payments/tsconfig.examples.json'))).toBe(false);
      expect(existsSync(join(outDir, 'packages/mcp-payments/turbo.json'))).toBe(false);
      expect(existsSync(join(outDir, 'packages/mcp-payments-proto/package.json'))).toBe(true);
      expect(existsSync(join(outDir, 'packages/mcp-payments-proto/proto/sample.proto'))).toBe(true);
      expect(existsSync(join(outDir, 'apps/internal/private.txt'))).toBe(false);

      expect(readFileSync(join(outDir, 'examples/paid-tool/src/server.test.ts'), 'utf8')).toContain(
        "../../../packages/mcp-payments/src/index.js",
      );
      expect(readFileSync(join(outDir, 'packages/mcp-payments/src/transport/auth.test.ts'), 'utf8')).toContain(
        "../../../../examples/custom-processor/src/server.js",
      );
      expect(readFileSync(join(outDir, 'packages/mcp-payments/bin/mcp-payments-conformance.test.ts'), 'utf8')).toContain(
        "../../../examples/custom-processor/src/server.js",
      );
      const stagedSdkPkg = JSON.parse(readFileSync(join(outDir, 'packages/mcp-payments/package.json'), 'utf8'));
      const root = JSON.parse(readFileSync(join(outDir, 'package.json'), 'utf8'));
      expect(root.devDependencies.typescript).toBe('5.9.3');
      expect(stagedSdkPkg.optionalDependencies.typescript).toBe('5.9.3');
      expect(stagedSdkPkg.scripts.typecheck).toBe('tsc --noEmit && tsc -p ../../tsconfig.examples.json --noEmit');
      const stagedProtoPkg = JSON.parse(readFileSync(join(outDir, 'packages/mcp-payments-proto/package.json'), 'utf8'));
      expect(stagedProtoPkg.scripts['proto:check']).toBe('node ../../.github/scripts/proto-check.mjs');
    } finally {
      rmSync(monorepo, {recursive: true, force: true});
      rmSync(outDir, {recursive: true, force: true});
    }
  });

  it('reverse-mirrors included workspace package paths and remapped top-level examples/templates without touching monorepo root files', () => {
    const publicRepo = initTempGitRepo('lane-pub-ws-');
    const monorepo = initTempGitRepo('lane-mono-ws-target-');
    try {
      mkdirSync(join(publicRepo, 'packages/mcp-payments/src'), {recursive: true});
      mkdirSync(join(publicRepo, 'packages/mcp-payments-proto/proto'), {recursive: true});
      mkdirSync(join(publicRepo, 'examples/paid-tool'), {recursive: true});
      mkdirSync(join(publicRepo, 'templates/nda-draft'), {recursive: true});
      writeFileSync(join(publicRepo, 'package.json'), '{"name":"public-root"}\n');
      writeFileSync(join(publicRepo, 'packages/mcp-payments/src/a.ts'), 'export const A = 1;\n');
      writeFileSync(join(publicRepo, 'packages/mcp-payments-proto/proto/p.proto'), 'syntax = "proto3";\n');
      writeFileSync(join(publicRepo, 'examples/paid-tool/README.md'), '# Demo\n');
      writeFileSync(join(publicRepo, 'templates/nda-draft/README.md'), '# Template\n');
      writeFileSync(join(publicRepo, 'PROVIDERS.md'), '# Registry\n');
      git(publicRepo, ['add', '-A']);
      git(publicRepo, ['commit', '-m', 'chore: base']);
      const baseSha = git(publicRepo, ['rev-parse', 'HEAD']);

      mkdirSync(join(monorepo, 'packages/mcp-payments/src'), {recursive: true});
      mkdirSync(join(monorepo, 'packages/mcp-payments-proto/proto'), {recursive: true});
      mkdirSync(join(monorepo, 'packages/mcp-payments/examples/paid-tool'), {recursive: true});
      mkdirSync(join(monorepo, 'packages/mcp-payments/templates/nda-draft'), {recursive: true});
      writeFileSync(join(monorepo, 'package.json'), '{"name":"monorepo-root"}\n');
      writeFileSync(join(monorepo, 'packages/mcp-payments/src/a.ts'), 'export const A = 1;\n');
      writeFileSync(join(monorepo, 'packages/mcp-payments-proto/proto/p.proto'), 'syntax = "proto3";\n');
      writeFileSync(join(monorepo, 'packages/mcp-payments/examples/paid-tool/README.md'), '# Demo\n');
      writeFileSync(join(monorepo, 'packages/mcp-payments/templates/nda-draft/README.md'), '# Template\n');
      writeFileSync(join(monorepo, 'packages/mcp-payments/PROVIDERS.md'), '# Registry\n');
      git(monorepo, ['add', '-A']);
      git(monorepo, ['commit', '-m', 'chore: mono base']);

      writeFileSync(join(publicRepo, 'package.json'), '{"name":"public-root-changed"}\n');
      writeFileSync(join(publicRepo, 'packages/mcp-payments/src/a.ts'), 'export const A = 2;\n');
      writeFileSync(join(publicRepo, 'packages/mcp-payments-proto/proto/p.proto'), 'syntax = "proto3";\npackage test;\n');
      writeFileSync(join(publicRepo, 'examples/paid-tool/README.md'), '# Demo updated\n');
      writeFileSync(join(publicRepo, 'templates/nda-draft/README.md'), '# Template updated\n');
      writeFileSync(join(publicRepo, 'PROVIDERS.md'), '# Registry updated\n');
      git(publicRepo, ['add', '-A']);
      git(publicRepo, ['commit', '-m', 'feat: update sdk, proto, examples, and templates']);
      const headSha = git(publicRepo, ['rev-parse', 'HEAD']);

      const res = mirrorCommitsToMonorepo({
        publicRepoDir: publicRepo,
        monorepoDir: monorepo,
        rangeSpec: `${baseSha}..${headSha}`,
        subdir: '',
        includePaths: ['packages/mcp-payments', 'packages/mcp-payments-proto', 'examples', 'templates', 'PROVIDERS.md'],
        pathRemaps: [
          ['examples/', 'packages/mcp-payments/examples/'],
          ['templates/', 'packages/mcp-payments/templates/'],
          ['PROVIDERS.md', 'packages/mcp-payments/PROVIDERS.md'],
        ],
      });

      expect(res.status).toBe('applied');
      expect(readFileSync(join(monorepo, 'package.json'), 'utf8')).toBe('{"name":"monorepo-root"}\n');
      expect(readFileSync(join(monorepo, 'packages/mcp-payments/src/a.ts'), 'utf8')).toContain('A = 2');
      expect(readFileSync(join(monorepo, 'packages/mcp-payments-proto/proto/p.proto'), 'utf8')).toContain('package test');
      expect(readFileSync(join(monorepo, 'packages/mcp-payments/examples/paid-tool/README.md'), 'utf8')).toContain('Demo updated');
      expect(readFileSync(join(monorepo, 'packages/mcp-payments/templates/nda-draft/README.md'), 'utf8')).toContain('Template updated');
      expect(readFileSync(join(monorepo, 'packages/mcp-payments/PROVIDERS.md'), 'utf8')).toContain('Registry updated');
    } finally {
      rmSync(publicRepo, {recursive: true, force: true});
      rmSync(monorepo, {recursive: true, force: true});
    }
  });
});
