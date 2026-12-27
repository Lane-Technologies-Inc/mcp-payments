#!/usr/bin/env node
/**
 * Stages `packages/mcp-payments` from the private Lane monorepo into a clean
 * standalone tree ready to mirror into the public `mcp-payments` repo.
 *
 * Design principles (matching Lane's monorepo hygiene standards):
 * - Zero root workspace install (`git archive` stages only the package subtree).
 * - Internal-leak gate runs strictly against the STAGED tree (never against
 *   monorepo root or the gate's own pattern list).
 * - Bidirectional loop prevention: detects commits carrying `Mirrored-From-Public:`
 *   so patches mirrored back from the public repo never bounce forward again.
 *
 * Usage:
 *   node .github/scripts/sync-from-monorepo.mjs \
 *     --source=/path/to/monorepo \
 *     --subdir=packages/mcp-payments \
 *     --out=/tmp/staged-mcp-payments \
 *     [--ref=HEAD] \
 *     [--from-worktree] \
 *     [--verify-hygiene]
 */
import {execFileSync} from 'node:child_process';
import {cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export const SYNCED_FROM_MONOREPO_TRAILER = 'Synced-From-Monorepo:';
export const MIRRORED_FROM_PUBLIC_TRAILER = 'Mirrored-From-Public:';
export const SKIP_MIRROR_BACK_TAG = '[skip mirror-back]';
export const DEFAULT_WORKSPACE_PACKAGES = ['packages/mcp-payments-proto', 'packages/mcp-payments'];

const INTERNAL_MARKER = ['lane', '-note:'].join('');
const INTERNAL_HOST_RE = /https?:\/\/[a-z0-9.-]*(aws\.getonlane\.com|lanedemo\.com|-staging\.|-dev-|-agents\.)/i;
const INTERNAL_IDENTIFIER_RE = /\b(?:DynamoDB|cognito|supabase|fargate|pulumi)\b|arn:aws:|AWS_ACCESS_KEY|AWS_SECRET|MCP_PAIRWISE_SALT|@lane\//i;
const FORBIDDEN_FILE_RE = /(?:^|\/)(?:\.env(?:\.[^/]+)?|turbo\.json|scripts\/internal\/.+)$/i;
const HYGIENE_SKIP_FILES = new Set([
  '.github/scripts/sync-from-monorepo.mjs',
  '.github/scripts/mirror-sync.test.ts',
  'src/lib/stage-public.test.ts',
  'packages/mcp-payments/.github/scripts/sync-from-monorepo.mjs',
  'packages/mcp-payments/.github/scripts/mirror-sync.test.ts',
  'packages/mcp-payments/src/lib/stage-public.test.ts',
]);
const ROOT_COPIED_DOCS = ['README.md', 'PROVIDERS.md', 'AGENTS.md', 'CLAUDE.md', 'CHANGELOG.md', 'LICENSE', '.gitignore'];
const ROOT_ONLY_PRIMARY_FILES = ['PROVIDERS.md', 'CLAUDE.md', '.gitignore', 'tsconfig.examples.json'];
const ROOT_ONLY_PACKAGE_FILES = ['README.md', 'LICENSE'];
const STAGE_PREPACK_CMD =
  'node -e "const fs=require(\'node:fs\');for(const f of [\'README.md\',\'LICENSE\'])try{fs.copyFileSync(\'../../\'+f,f)}catch{}" && node --run build:dist';
const STAGE_POSTPACK_CMD =
  'node -e "const fs=require(\'node:fs\');for(const f of [\'README.md\',\'LICENSE\'])fs.rmSync(f,{force:true})"';
const HOISTED_PRIMARY_DIRS = ['examples', 'templates'];
const WORKSPACE_TSCONFIG_EXAMPLES = {
  extends: './packages/mcp-payments/tsconfig.json',
  compilerOptions: {
    noEmit: false,
    declaration: false,
    declarationMap: false,
    rootDir: '.',
    outDir: '.examples-dist',
    baseUrl: '.',
    paths: {
      '@getonlane/mcp-payments': ['./packages/mcp-payments/src/index.ts'],
      '@getonlane/mcp-payments/ap2': ['./packages/mcp-payments/src/ap2.ts'],
      '@getonlane/mcp-payments/signing': ['./packages/mcp-payments/src/signing.ts'],
      '@getonlane/mcp-payments/providers': ['./packages/mcp-payments/src/providers.ts'],
      '@getonlane/mcp-payments/providers/conformance': ['./packages/mcp-payments/src/conformance.ts'],
    },
  },
  include: ['examples/**/*.ts', 'templates/**/*.ts'],
  exclude: ['**/*.test.ts'],
};
const WORKSPACE_ROOT_PACKAGE_JSON = {
  name: 'mcp-payments-workspace',
  private: true,
  type: 'module',
  packageManager: 'pnpm@10.24.0',
  engines: {
    node: '>=22.14.0',
  },
  scripts: {
    dev: 'node examples/paid-tool/run-dev.mjs',
    build:
      'pnpm --filter @getonlane/mcp-payments-proto run build:dist && pnpm --filter @getonlane/mcp-payments run build:dist',
    typecheck:
      'pnpm --filter @getonlane/mcp-payments-proto run build:dist && pnpm --filter @getonlane/mcp-payments-proto run typecheck && pnpm --filter @getonlane/mcp-payments run typecheck',
    test: 'pnpm --filter @getonlane/mcp-payments-proto run build:dist && pnpm --filter @getonlane/mcp-payments-proto run test && pnpm --filter @getonlane/mcp-payments run build:dist && pnpm --filter @getonlane/mcp-payments run test',
    smoke:
      'pnpm --filter @getonlane/mcp-payments-proto run build:dist && pnpm --filter @getonlane/mcp-payments run build:dist && pnpm --filter @getonlane/mcp-payments run smoke',
    'proto:lint': 'pnpm --filter @getonlane/mcp-payments-proto run proto:lint',
    'proto:check': 'pnpm --filter @getonlane/mcp-payments-proto run proto:check',
    'proto:breaking': 'pnpm --filter @getonlane/mcp-payments-proto run proto:breaking',
  },
};
const WORKSPACE_YAML = 'packages:\n  - packages/*\n';
const STRIPPED_RELATIVE_PATHS = [
  'turbo.json',
  '.sst',
  'node_modules',
  'dist',
  '.examples-dist',
  '.pnpm-store',
  '.DS_Store',
  'pnpm-lock.yaml',
];

const IGNORED_SEGMENT_NAMES = new Set([
  '.git',
  'node_modules',
  'dist',
  '.examples-dist',
  '.pnpm-store',
  '.turbo',
  '.DS_Store',
  '.venv',
  '.pytest_cache',
  '.ruff_cache',
  '__pycache__',
]);

export function shouldForwardSyncCommit(commitMessage) {
  if (!commitMessage) return true;
  return !commitMessage.includes(MIRRORED_FROM_PUBLIC_TRAILER);
}

export function formatForwardSyncCommitMessage(monorepoSha, subject) {
  const cleanSubject = (subject || 'chore(sync): mirror updates from monorepo').trim();
  return [
    cleanSubject,
    '',
    `${SYNCED_FROM_MONOREPO_TRAILER} ${monorepoSha}`,
    SKIP_MIRROR_BACK_TAG,
  ].join('\n');
}

function walkFiles(dir, baseDir = dir) {
  const out = [];
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    if (IGNORED_SEGMENT_NAMES.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, baseDir));
    } else if (entry.isFile()) {
      out.push(relative(baseDir, full).replace(/\\/g, '/'));
    }
  }
  return out.sort();
}

/**
 * Scans a staged public tree for internal markers, staging/AWS hostnames,
 * forbidden secret/env files, and version parity between package.json and the User-Agent.
 */
export function verifyStagedTreeHygiene(stagedDir) {
  const findings = [];
  const files = walkFiles(stagedDir);

  for (const rel of files) {
    if (FORBIDDEN_FILE_RE.test(rel)) {
      findings.push(`forbidden file in staged tree: ${rel}`);
      continue;
    }
    const full = join(stagedDir, rel);
    if (HYGIENE_SKIP_FILES.has(rel)) {
      continue;
    }
    const buf = readFileSync(full);
    if (buf.length > 2 * 1024 * 1024) continue;
    if (buf.includes(0)) continue; // binary
    const text = buf.toString('utf8');
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes(INTERNAL_MARKER)) {
        findings.push(`${rel}:${i + 1} contains forbidden internal marker`);
      }
      const hostMatch = INTERNAL_HOST_RE.exec(line);
      if (hostMatch) {
        findings.push(`${rel}:${i + 1} contains internal hostname (${hostMatch[0]})`);
      }
      // Public merchant auth integrations refer to the npm scope and the recipe name.
      // Check the rest of each line, including any provider host or internal identifier.
      const sdkPath = rel.replace(/^packages\/mcp-payments\//, '');
      const checked = sdkPath === 'src/doctor-scan.ts' || sdkPath === 'src/doctor.test.ts'
        ? line.replace(/'@supabase\/(?:ssr)?'|'supabase'/g, "''")
        : sdkPath === 'fixtures/recipes.fixture.ts'
          ? line.replace("'../recipes/auth/supabase.js'", "''")
          : sdkPath === 'README.md' || sdkPath === 'CHANGELOG.md'
            ? line.replace(/`supabase`/g, '``')
            : line;
      const idMatch = INTERNAL_IDENTIFIER_RE.exec(checked);
      if (idMatch) {
        findings.push(`${rel}:${i + 1} contains internal identifier (${idMatch[0]})`);
      }
    }
  }

  const sdkDir = existsSync(join(stagedDir, 'packages/mcp-payments/package.json'))
    ? join(stagedDir, 'packages/mcp-payments')
    : stagedDir;
  const pkgPath = join(sdkDir, 'package.json');
  if (existsSync(pkgPath)) {
    const pkgVersion = JSON.parse(readFileSync(pkgPath, 'utf8')).version;
    const uaPath = join(sdkDir, 'src/definitions.ts');
    if (existsSync(uaPath)) {
      const m = /lane-mcp-payments\/([^'"]+)/.exec(readFileSync(uaPath, 'utf8'));
      if (!m || m[1] !== pkgVersion) {
        findings.push(`version mismatch: package.json (${pkgVersion}) vs src/definitions.ts (${m?.[1] ?? 'missing'})`);
      }
    }
  }

  return {ok: findings.length === 0, findings, fileCount: files.length};
}

function extractSubdir({absSource, cleanSubdir, destDir, ref, fromWorktree}) {
  rmSync(destDir, {recursive: true, force: true});
  mkdirSync(destDir, {recursive: true});

  if (fromWorktree) {
    const srcPath = cleanSubdir ? join(absSource, cleanSubdir) : absSource;
    if (!existsSync(srcPath)) {
      throw new Error(`Monorepo subdirectory does not exist: ${srcPath}`);
    }
    cpSync(srcPath, destDir, {
      recursive: true,
      filter: (p) => {
        const rel = relative(srcPath, p).replace(/\\/g, '/');
        if (!rel) return true;
        const segments = rel.split('/');
        if (segments.some((seg) => IGNORED_SEGMENT_NAMES.has(seg))) return false;
        return !STRIPPED_RELATIVE_PATHS.some((s) => rel === s || rel.startsWith(`${s}/`));
      },
    });
  } else {
    const tarBuf = execFileSync(
      'git',
      ['-C', absSource, 'archive', '--format=tar', ref, ...(cleanSubdir ? [cleanSubdir] : [])],
      {maxBuffer: 128 * 1024 * 1024},
    );
    const stripDepth = cleanSubdir ? cleanSubdir.split('/').length : 0;
    const tarArgs = ['-xf', '-', '-C', destDir];
    if (stripDepth > 0) tarArgs.push(`--strip-components=${stripDepth}`);
    execFileSync('tar', tarArgs, {input: tarBuf});

    for (const rel of STRIPPED_RELATIVE_PATHS) {
      rmSync(join(destDir, rel), {recursive: true, force: true});
    }
  }
}

/**
 * Stages `subdir` from `sourceRepo` into `outDir` via `git archive` (or direct
 * worktree copy if `fromWorktree` is true) and strips monorepo-only artifacts.
 */
export function stageFromMonorepo({
  sourceRepo,
  subdir = 'packages/mcp-payments',
  outDir,
  ref = 'HEAD',
  fromWorktree = false,
  verifyHygiene = true,
}) {
  const absSource = resolve(sourceRepo);
  const absOut = resolve(outDir);
  const cleanSubdir = subdir.replace(/^\/+|\/+$/g, '');

  extractSubdir({absSource, cleanSubdir, destDir: absOut, ref, fromWorktree});

  const hygiene = verifyHygiene ? verifyStagedTreeHygiene(absOut) : {ok: true, findings: [], fileCount: 0};
  if (verifyHygiene && !hygiene.ok) {
    const err = new Error(`Staged tree failed public hygiene gate:\n- ${hygiene.findings.join('\n- ')}`);
    err.findings = hygiene.findings;
    throw err;
  }

  return {stagedDir: absOut, hygiene};
}

function readOptionalText(filePath) {
  try {
    return readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function rewriteFileText(filePath, replacements) {
  const original = readOptionalText(filePath);
  if (original === null) return;
  let next = original;
  for (const [pattern, replacement] of replacements) {
    next = next.replaceAll(pattern, replacement);
  }
  if (next !== original) {
    writeFileSync(filePath, next, 'utf8');
  }
}

function rewriteHoistedWorkspaceFiles(absOut, cleanPrimary) {
  for (const dirName of HOISTED_PRIMARY_DIRS) {
    const hoistedDir = join(absOut, dirName);
    let files;
    try {
      files = walkFiles(hoistedDir);
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') continue;
      throw err;
    }
    for (const rel of files) {
      if (!rel.endsWith('.test.ts')) continue;
      rewriteFileText(join(hoistedDir, rel), [
        ["from '../../../src/", `from '../../../${cleanPrimary}/src/`],
        ["from '../../../fixtures/", `from '../../../${cleanPrimary}/fixtures/`],
      ]);
    }
  }

  const primaryDir = join(absOut, cleanPrimary);
  rewriteFileText(join(primaryDir, 'src/transport/auth.test.ts'), [
    ["from '../../examples/", "from '../../../../examples/"],
  ]);
  rewriteFileText(join(primaryDir, 'bin/mcp-payments-conformance.test.ts'), [
    ["from '../examples/", "from '../../../examples/"],
  ]);

  const primaryTsconfigPath = join(primaryDir, 'tsconfig.json');
  const rawPrimaryTsconfig = readOptionalText(primaryTsconfigPath);
  if (rawPrimaryTsconfig !== null) {
    const tsconfig = JSON.parse(rawPrimaryTsconfig);
    if (tsconfig.compilerOptions && typeof tsconfig.compilerOptions === 'object') {
      tsconfig.compilerOptions.rootDir = '../..';
    }
    if (Array.isArray(tsconfig.include)) {
      tsconfig.include = tsconfig.include.map((entry) => {
        if (entry === '.github/scripts/**/*.test.ts') return '../../.github/scripts/**/*.test.ts';
        if (entry === 'templates/**/*.test.ts') return '../../templates/**/*.test.ts';
        return entry;
      });
    }
    writeFileSync(primaryTsconfigPath, `${JSON.stringify(tsconfig, null, 2)}\n`, 'utf8');
  }

  const primaryPkgPath = join(primaryDir, 'package.json');
  const rawPrimaryPkg = readOptionalText(primaryPkgPath);
  if (rawPrimaryPkg !== null) {
    const pkg = JSON.parse(rawPrimaryPkg);
    if (pkg.scripts && typeof pkg.scripts === 'object') {
      if (pkg.scripts.dev) pkg.scripts.dev = 'node ../../examples/paid-tool/run-dev.mjs';
      if (pkg.scripts.typecheck) pkg.scripts.typecheck = 'tsc --noEmit && tsc -p ../../tsconfig.examples.json --noEmit';
      if (pkg.scripts['typecheck:examples']) pkg.scripts['typecheck:examples'] = 'tsc -p ../../tsconfig.examples.json --noEmit';
      if (pkg.scripts['version:bump']) pkg.scripts['version:bump'] = 'node ../../.github/scripts/bump-version.mjs';
      if (pkg.scripts['deprecate:legacy']) pkg.scripts['deprecate:legacy'] = 'node ../../.github/scripts/deprecate-legacy.mjs';
      if (pkg.scripts.prepack) {
        pkg.scripts.prepack = STAGE_PREPACK_CMD;
        pkg.scripts.postpack = STAGE_POSTPACK_CMD;
      }
      writeFileSync(primaryPkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
    }
  }

  const protoPkgPath = join(absOut, 'packages/mcp-payments-proto/package.json');
  const rawProtoPkg = readOptionalText(protoPkgPath);
  if (rawProtoPkg !== null) {
    const pkg = JSON.parse(rawProtoPkg);
    if (pkg.scripts && typeof pkg.scripts === 'object') {
      if (pkg.scripts['proto:check']) pkg.scripts['proto:check'] = 'node ../../.github/scripts/proto-check.mjs';
      if (pkg.scripts['proto:breaking']) pkg.scripts['proto:breaking'] = 'node ../../.github/scripts/proto-breaking.mjs';
      if (pkg.scripts.prepack) {
        pkg.scripts.prepack = STAGE_PREPACK_CMD;
        pkg.scripts.postpack = STAGE_POSTPACK_CMD;
      }
      writeFileSync(protoPkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
    }
  }
}

export function stageWorkspaceFromMonorepo({
  sourceRepo,
  packages = DEFAULT_WORKSPACE_PACKAGES,
  primaryPackage = 'packages/mcp-payments',
  outDir,
  ref = 'HEAD',
  fromWorktree = false,
  verifyHygiene = true,
}) {
  const absSource = resolve(sourceRepo);
  const absOut = resolve(outDir);
  const cleanPrimary = primaryPackage.replace(/^\/+|\/+$/g, '');
  const cleanPackages = packages.map((p) => p.replace(/^\/+|\/+$/g, '')).filter(Boolean);

  if (cleanPackages.length === 0) {
    throw new Error('stageWorkspaceFromMonorepo requires at least one package path');
  }

  rmSync(absOut, {recursive: true, force: true});
  mkdirSync(absOut, {recursive: true});

  for (const pkgSubdir of cleanPackages) {
    if (pkgSubdir.includes('..') || pkgSubdir.startsWith('/')) {
      throw new Error(`Invalid package path: ${pkgSubdir}`);
    }
    extractSubdir({
      absSource,
      cleanSubdir: pkgSubdir,
      destDir: join(absOut, pkgSubdir),
      ref,
      fromWorktree,
    });
  }

  const primaryDir = join(absOut, cleanPrimary);
  if (!existsSync(primaryDir)) {
    throw new Error(`Primary package was not staged: ${cleanPrimary}`);
  }

  const primaryWorkflows = join(primaryDir, '.github/workflows');
  if (existsSync(primaryWorkflows)) {
    mkdirSync(join(absOut, '.github'), {recursive: true});
    cpSync(primaryWorkflows, join(absOut, '.github/workflows'), {recursive: true});
    rmSync(primaryWorkflows, {recursive: true, force: true});
  }

  const primaryReleaseConfig = join(primaryDir, '.github/release.yml');
  if (existsSync(primaryReleaseConfig)) {
    mkdirSync(join(absOut, '.github'), {recursive: true});
    cpSync(primaryReleaseConfig, join(absOut, '.github/release.yml'));
    rmSync(primaryReleaseConfig, {force: true});
  }

  for (const pkgSubdir of cleanPackages) {
    const pkgDir = join(absOut, pkgSubdir);
    const pkgScripts = join(pkgDir, '.github/scripts');
    if (existsSync(pkgScripts)) {
      mkdirSync(join(absOut, '.github/scripts'), {recursive: true});
      cpSync(pkgScripts, join(absOut, '.github/scripts'), {recursive: true});
    }
    rmSync(join(pkgDir, '.github'), {recursive: true, force: true});
  }

  for (const dirName of HOISTED_PRIMARY_DIRS) {
    const srcDir = join(primaryDir, dirName);
    if (existsSync(srcDir)) {
      cpSync(srcDir, join(absOut, dirName), {recursive: true});
      rmSync(srcDir, {recursive: true, force: true});
    }
  }

  for (const doc of ROOT_COPIED_DOCS) {
    const srcDoc = join(primaryDir, doc);
    if (existsSync(srcDoc)) {
      cpSync(srcDoc, join(absOut, doc));
    }
  }

  for (const rootOnlyFile of ROOT_ONLY_PRIMARY_FILES) {
    rmSync(join(primaryDir, rootOnlyFile), {force: true});
  }

  for (const pkgSubdir of cleanPackages) {
    const pkgDir = join(absOut, pkgSubdir);
    for (const pkgDoc of ROOT_ONLY_PACKAGE_FILES) {
      rmSync(join(pkgDir, pkgDoc), {force: true});
    }
  }

  rewriteHoistedWorkspaceFiles(absOut, cleanPrimary);

  const primaryPkgPath = join(primaryDir, 'package.json');
  const rawPrimaryPkg = readOptionalText(primaryPkgPath);
  const primaryPkg = rawPrimaryPkg !== null ? JSON.parse(rawPrimaryPkg) : {};
  const rootDevDependencies = {
    ...(primaryPkg.name ? {[primaryPkg.name]: 'workspace:*'} : {}),
    ...(primaryPkg.dependencies ?? {}),
    ...(primaryPkg.optionalDependencies ?? {}),
    ...(primaryPkg.devDependencies ?? {}),
  };
  const rootPackageJson = {
    ...WORKSPACE_ROOT_PACKAGE_JSON,
    ...(Object.keys(rootDevDependencies).length > 0 ? {devDependencies: rootDevDependencies} : {}),
  };

  writeFileSync(join(absOut, 'pnpm-workspace.yaml'), WORKSPACE_YAML, 'utf8');
  writeFileSync(join(absOut, 'package.json'), `${JSON.stringify(rootPackageJson, null, 2)}\n`, 'utf8');
  writeFileSync(
    join(absOut, 'tsconfig.examples.json'),
    `${JSON.stringify(WORKSPACE_TSCONFIG_EXAMPLES, null, 2)}\n`,
    'utf8',
  );

  const hygiene = verifyHygiene ? verifyStagedTreeHygiene(absOut) : {ok: true, findings: [], fileCount: 0};
  if (verifyHygiene && !hygiene.ok) {
    const err = new Error(`Staged tree failed public hygiene gate:\n- ${hygiene.findings.join('\n- ')}`);
    err.findings = hygiene.findings;
    throw err;
  }

  return {stagedDir: absOut, hygiene, packages: cleanPackages};
}

function main(argv) {
  const getArg = (name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const sourceRepo = getArg('source');
  const outDir = getArg('out');
  const workspace = argv.includes('--workspace');
  const packagesArg = getArg('packages');
  const subdir = getArg('subdir') ?? 'packages/mcp-payments';
  const ref = getArg('ref') ?? 'HEAD';
  const fromWorktree = argv.includes('--from-worktree');
  const verifyHygiene = !argv.includes('--no-verify-hygiene');

  if (!sourceRepo || !outDir) {
    console.error(
      'Usage: node .github/scripts/sync-from-monorepo.mjs --source=<monorepo> --out=<staged-dir> [--workspace] [--packages=a,b] [--subdir=packages/mcp-payments] [--ref=HEAD] [--from-worktree]',
    );
    process.exit(1);
  }

  if (workspace || packagesArg) {
    const packages = packagesArg
      ? packagesArg
          .split(',')
          .map((p) => p.trim())
          .filter(Boolean)
      : DEFAULT_WORKSPACE_PACKAGES;
    const result = stageWorkspaceFromMonorepo({
      sourceRepo,
      packages,
      primaryPackage: subdir,
      outDir,
      ref,
      fromWorktree,
      verifyHygiene,
    });
    console.log(
      `Staged workspace (${result.packages.join(', ')}; ${result.hygiene.fileCount} files) into ${result.stagedDir} (hygiene gate: PASS).`,
    );
    return;
  }

  const result = stageFromMonorepo({sourceRepo, subdir, outDir, ref, fromWorktree, verifyHygiene});
  console.log(
    `Staged ${result.hygiene.fileCount} files from ${sourceRepo}/${subdir} into ${result.stagedDir} (hygiene gate: PASS).`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2));
}
