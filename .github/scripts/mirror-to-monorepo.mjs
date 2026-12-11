#!/usr/bin/env node
/**
 * Reverse mirror helper: patches merged commits from the public `mcp-payments`
 * repository back into the private Lane monorepo (`packages/mcp-payments` by default)
 * via `git format-patch` + `git am --3way --directory=<subdir>`.
 *
 * Guarantees:
 * - Bidirectional loop prevention: skips commits carrying `Synced-From-Monorepo:`
 *   or `[skip mirror-back]`, and stamps mirrored commits with `Mirrored-From-Public:`.
 * - Preserves original contributor authorship and commit messages.
 * - Excludes public-repo-only workflow files from patches.
 * - Conflict-safe: on any 3-way conflict, aborts cleanly and writes `.patch` files
 *   to `patchOutDir` so CI uploads them and opens a conflict-resolution PR/issue.
 *
 * Usage:
 *   node .github/scripts/mirror-to-monorepo.mjs \
 *     --public-repo=. \
 *     --monorepo=/tmp/monorepo \
 *     --range=<before>..<after> \
 *     --subdir=packages/mcp-payments \
 *     --public-repo-slug=Lane-Technologies-Inc/mcp-payments \
 *     [--branch=mirror/mcp-payments-<sha>] \
 *     [--exclude=.github/workflows/mirror-to-monorepo.yml] \
 *     [--patch-out=/tmp/mirror-patches] \
 *     [--json]
 */
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  MIRRORED_FROM_PUBLIC_TRAILER,
  SKIP_MIRROR_BACK_TAG,
  SYNCED_FROM_MONOREPO_TRAILER,
} from './sync-from-monorepo.mjs';

export const DEFAULT_MIRROR_EXCLUDES = [
  '.github/workflows/mirror-to-monorepo.yml',
  '.github/workflows/deprecate-legacy.yml',
];

function git(cwd, args, opts = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...opts,
  });
}

export function shouldMirrorPublicCommit(commitMessage) {
  if (!commitMessage) return false;
  if (commitMessage.includes(SYNCED_FROM_MONOREPO_TRAILER)) return false;
  if (commitMessage.includes(SKIP_MIRROR_BACK_TAG)) return false;
  return true;
}

export function stampPatchWithTrailer(patchText, publicRepoSlug, sha) {
  const trailer = `${MIRRORED_FROM_PUBLIC_TRAILER} ${publicRepoSlug}@${sha}`;
  if (patchText.includes(trailer)) return patchText;
  const sepIdx = patchText.indexOf('\n---\n');
  if (sepIdx === -1) return patchText;
  const head = patchText.slice(0, sepIdx).trimEnd();
  const tail = patchText.slice(sepIdx);
  return `${head}\n\n${trailer}${tail}`;
}

export function remapPatchPaths(patchText, pathRemaps) {
  if (!pathRemaps || pathRemaps.length === 0) return patchText;
  const normalized = pathRemaps
    .map(([from, to]) => [from.replace(/^\/+/, ''), to.replace(/^\/+/, '')])
    .filter(([from]) => Boolean(from));
  if (normalized.length === 0) return patchText;
  const remap = (p) => {
    for (const [from, to] of normalized) {
      if (p === from || p.startsWith(from)) {
        return `${to}${p.slice(from.length)}`;
      }
    }
    return p;
  };
  return patchText
    .split('\n')
    .map((line) => {
      if (line.startsWith('diff --git a/')) {
        const m = /^diff --git a\/(\S+) b\/(\S+)$/.exec(line);
        if (m) return `diff --git a/${remap(m[1])} b/${remap(m[2])}`;
      }
      if (line.startsWith('--- a/')) return `--- a/${remap(line.slice(6))}`;
      if (line.startsWith('+++ b/')) return `+++ b/${remap(line.slice(6))}`;
      if (line.startsWith('rename from ')) return `rename from ${remap(line.slice(12))}`;
      if (line.startsWith('rename to ')) return `rename to ${remap(line.slice(10))}`;
      if (line.startsWith('copy from ')) return `copy from ${remap(line.slice(10))}`;
      if (line.startsWith('copy to ')) return `copy to ${remap(line.slice(8))}`;
      return line;
    })
    .join('\n');
}

const SAFE_RANGE_RE = /^[A-Za-z0-9._/^~:@-]+(?:\.\.\.?[A-Za-z0-9._/^~:@-]+)?$/;

export function collectMirrorableCommits(publicRepoDir, rangeSpec) {
  if (typeof rangeSpec !== 'string' || rangeSpec.startsWith('-') || !SAFE_RANGE_RE.test(rangeSpec)) {
    throw new Error(`invalid git rangeSpec: ${String(rangeSpec)}`);
  }
  const raw = git(publicRepoDir, ['rev-list', '--reverse', '--no-merges', rangeSpec]).trim();
  if (!raw) return {included: [], skipped: []};
  const shas = raw.split('\n').filter(Boolean);
  const included = [];
  const skipped = [];

  for (const sha of shas) {
    const message = git(publicRepoDir, ['show', '-s', '--format=%B', sha]);
    const subject = git(publicRepoDir, ['show', '-s', '--format=%s', sha]).trim();
    const author = git(publicRepoDir, ['show', '-s', '--format=%an <%ae>', sha]).trim();
    if (shouldMirrorPublicCommit(message)) {
      included.push({sha, subject, author});
    } else {
      skipped.push({sha, subject, reason: 'loop-prevention-marker'});
    }
  }
  return {included, skipped};
}

export function mirrorCommitsToMonorepo({
  publicRepoDir,
  monorepoDir,
  rangeSpec,
  subdir = 'packages/mcp-payments',
  publicRepoSlug = 'Lane-Technologies-Inc/mcp-payments',
  branchName,
  includePaths = [],
  pathRemaps = [],
  excludes = DEFAULT_MIRROR_EXCLUDES,
  patchOutDir,
}) {
  const absPublic = resolve(publicRepoDir);
  const absMono = resolve(monorepoDir);
  const cleanSubdir = subdir.replace(/^\/+|\/+$/g, '');
  const cleanIncludes = includePaths
    .map((p) => p.replace(/^\/+|\/+$/g, ''))
    .filter(Boolean);
  for (const inc of cleanIncludes) {
    if (inc.startsWith('-') || inc.includes('..')) {
      throw new Error(`invalid includePath: ${inc}`);
    }
  }
  const {included, skipped} = collectMirrorableCommits(absPublic, rangeSpec);

  if (included.length === 0) {
    return {
      status: 'noop',
      applied: [],
      skipped,
      patchFiles: [],
      branch: null,
    };
  }

  const workPatchDir = patchOutDir ? resolve(patchOutDir) : mkdtempSync(join(tmpdir(), 'lane-mirror-patches-'));
  mkdirSync(workPatchDir, {recursive: true});

  const basePaths = cleanIncludes.length > 0 ? cleanIncludes : ['.'];
  const pathspec = ['--', ...basePaths, ...excludes.map((p) => `:(exclude)${p}`)];
  const generatedPatches = [];

  for (let i = 0; i < included.length; i++) {
    const commit = included[i];
    const tmpSingle = mkdtempSync(join(tmpdir(), 'lane-patch-one-'));
    try {
      git(absPublic, [
        'format-patch',
        '-1',
        '--binary',
        '--full-index',
        '-o',
        tmpSingle,
        commit.sha,
        ...pathspec,
      ]);
      const files = readdirSync(tmpSingle).filter((f) => f.endsWith('.patch')).sort();
      if (files.length === 0) {
        skipped.push({sha: commit.sha, subject: commit.subject, reason: 'excluded-paths-only'});
        continue;
      }
      const rawPatch = readFileSync(join(tmpSingle, files[0]), 'utf8');
      // Skip empty diff patches (when all changed files were excluded)
      if (!rawPatch.includes('\ndiff --git ')) {
        skipped.push({sha: commit.sha, subject: commit.subject, reason: 'excluded-paths-only'});
        continue;
      }
      const stamped = remapPatchPaths(stampPatchWithTrailer(rawPatch, publicRepoSlug, commit.sha), pathRemaps);
      const outName = `${String(i + 1).padStart(4, '0')}-${commit.sha.slice(0, 12)}.patch`;
      const outPath = join(workPatchDir, outName);
      writeFileSync(outPath, stamped, 'utf8');
      generatedPatches.push({...commit, patchFile: outPath});
    } finally {
      rmSync(tmpSingle, {recursive: true, force: true});
    }
  }

  if (generatedPatches.length === 0) {
    return {
      status: 'noop',
      applied: [],
      skipped,
      patchFiles: [],
      branch: null,
    };
  }

  const targetBranch =
    branchName ?? `mirror/mcp-payments-${generatedPatches[generatedPatches.length - 1].sha.slice(0, 10)}`;
  git(absMono, ['checkout', '-B', targetBranch]);

  const applied = [];
  for (const item of generatedPatches) {
    try {
      const amArgs = ['am', '--3way'];
      if (cleanSubdir) amArgs.push(`--directory=${cleanSubdir}`);
      amArgs.push(item.patchFile);
      git(absMono, amArgs);
      const monoSha = git(absMono, ['rev-parse', 'HEAD']).trim();
      applied.push({...item, monorepoSha: monoSha});
    } catch (err) {
      try {
        git(absMono, ['am', '--abort']);
      } catch {
        // ignore if already clean
      }
      return {
        status: 'conflict',
        branch: targetBranch,
        applied,
        skipped,
        conflictingCommit: item,
        error: err instanceof Error ? err.message : String(err),
        patchFiles: generatedPatches.map((p) => p.patchFile),
      };
    }
  }

  return {
    status: 'applied',
    branch: targetBranch,
    applied,
    skipped,
    patchFiles: generatedPatches.map((p) => p.patchFile),
  };
}

function main(argv) {
  const getArg = (name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const publicRepoDir = getArg('public-repo') ?? '.';
  const monorepoDir = getArg('monorepo');
  const rangeSpec = getArg('range');
  const subdir = getArg('subdir') ?? 'packages/mcp-payments';
  const publicRepoSlug = getArg('public-repo-slug') ?? 'Lane-Technologies-Inc/mcp-payments';
  const branchName = getArg('branch');
  const patchOutDir = getArg('patch-out');
  const asJson = argv.includes('--json');
  const includePaths = argv.filter((a) => a.startsWith('--include=')).map((a) => a.slice('--include='.length));
  const pathRemaps = argv
    .filter((a) => a.startsWith('--remap='))
    .map((a) => {
      const pair = a.slice('--remap='.length);
      const eq = pair.indexOf('=');
      if (eq <= 0) throw new Error(`invalid --remap value: ${pair}`);
      return [pair.slice(0, eq), pair.slice(eq + 1)];
    });
  const excludesRaw = argv.filter((a) => a.startsWith('--exclude=')).map((a) => a.slice('--exclude='.length));
  const excludes = excludesRaw.length > 0 ? excludesRaw : DEFAULT_MIRROR_EXCLUDES;

  if (!monorepoDir || !rangeSpec) {
    console.error(
      'Usage: node .github/scripts/mirror-to-monorepo.mjs --monorepo=<dir> --range=<before>..<after> [--public-repo=.] [--subdir=packages/mcp-payments] [--include=...] [--remap=from=to] [--branch=...] [--patch-out=...] [--json]',
    );
    process.exit(1);
  }

  const result = mirrorCommitsToMonorepo({
    publicRepoDir,
    monorepoDir,
    rangeSpec,
    subdir,
    publicRepoSlug,
    branchName,
    includePaths,
    pathRemaps,
    excludes,
    patchOutDir,
  });

  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    console.log(
      `[mirror-to-monorepo] status=${result.status} applied=${result.applied.length} skipped=${result.skipped.length}`,
    );
  }
  if (result.status === 'conflict') process.exit(2);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2));
}
