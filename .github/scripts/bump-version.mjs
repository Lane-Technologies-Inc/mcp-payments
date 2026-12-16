#!/usr/bin/env node
import {execFileSync} from 'node:child_process';
import {existsSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const SCRIPT_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const DEFAULT_ROOT = existsSync(join(SCRIPT_ROOT, 'packages/mcp-payments/package.json'))
  ? join(SCRIPT_ROOT, 'packages/mcp-payments')
  : SCRIPT_ROOT;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const CONVENTIONAL_RE = /^([a-z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/;
const IGNORED_SUBJECT_RE = /^(?:release(?:\([^)]+\))?:|sync:|Merge\b)/i;
const PKG_SCOPE_RE = /(?:^|,)\s*mcp-payments(?:[/-]|$)/i;
const NON_RELEASABLE_TYPES = new Set(['chore', 'docs', 'test', 'ci', 'style', 'build']);
const NON_RUNTIME_FILE_RE = /(?:^|\/)(?:scripts\/|turbo\.json$|[^/]+\.(?:test|spec|fixture)\.[^/]+$|[^/]+\.md$)/i;

const NPM_PKG = '@getonlane/mcp-payments';
const PROTO_NPM_PKG = '@getonlane/mcp-payments-proto';

export function parseSemver(version) {
  const m = SEMVER_RE.exec(version.trim());
  if (!m) throw new Error(`Invalid semver version: ${version}`);
  return {major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3])};
}

export function bumpSemver(version, bump) {
  if (SEMVER_RE.test(bump)) return bump;
  const v = parseSemver(version);
  if (bump === 'major') return `${v.major + 1}.0.0`;
  if (bump === 'minor') return `${v.major}.${v.minor + 1}.0`;
  if (bump === 'patch') return `${v.major}.${v.minor}.${v.patch + 1}`;
  throw new Error(`Unsupported bump target: ${bump} (expected auto, patch, minor, major, or X.Y.Z)`);
}

export function cleanDescription(raw) {
  return raw
    .replace(/\s*\(LTI-\d+\)/gi, '')
    .replace(/\s*\[LTI-\d+\]/gi, '')
    .replace(/^LTI-\d+[:\s-]+/i, '')
    .replace(/\s*\(#\d+\)\s*$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function parseCommit(commit) {
  const subject = (commit.subject ?? '').trim();
  const body = (commit.body ?? '').trim();
  if (!subject || IGNORED_SUBJECT_RE.test(subject)) return null;

  const breakingInBody = /^BREAKING[ -]CHANGE:\s*(.+)$/m.exec(body);
  const changelogTrailer = /^Changelog:\s*(.+)$/im.exec(body);
  const changelogNote = changelogTrailer ? cleanDescription(changelogTrailer[1]) : null;
  const m = CONVENTIONAL_RE.exec(subject);
  if (m) {
    const [, type, scope, bang, desc] = m;
    const breaking = Boolean(bang || breakingInBody);
    const summary = cleanDescription(desc);
    const breakingNote = breakingInBody ? cleanDescription(breakingInBody[1]) : summary;
    return {
      sha: commit.sha ?? '',
      type: type.toLowerCase(),
      scope: scope ?? null,
      breaking,
      summary,
      breakingNote,
      changelogNote,
      packageScoped: commit.packageScoped ?? true,
      touchesRuntime: commit.touchesRuntime ?? true,
    };
  }

  const summary = cleanDescription(subject);
  return {
    sha: commit.sha ?? '',
    type: 'other',
    scope: null,
    breaking: Boolean(breakingInBody),
    summary,
    breakingNote: breakingInBody ? cleanDescription(breakingInBody[1]) : summary,
    changelogNote,
    packageScoped: commit.packageScoped ?? true,
    touchesRuntime: commit.touchesRuntime ?? true,
  };
}

export function determineBump(commits) {
  let level = null;
  const raise = next => {
    const rank = {patch: 1, minor: 2, major: 3};
    if (!level || rank[next] > rank[level]) level = next;
  };
  for (const c of commits) {
    if (c.breaking && (c.packageScoped || c.touchesRuntime)) {
      raise('major');
      continue;
    }
    if (NON_RELEASABLE_TYPES.has(c.type) && !c.changelogNote) continue;
    if (!c.packageScoped) {
      if (c.touchesRuntime) raise('patch');
      continue;
    }
    if (c.type === 'feat') {
      raise('minor');
    } else if (
      c.type === 'fix' ||
      c.type === 'perf' ||
      c.type === 'refactor' ||
      c.type === 'revert' ||
      c.type === 'other' ||
      c.changelogNote
    ) {
      raise('patch');
    }
  }
  return level;
}

export function formatChangelogSection(version, dateIso, commits) {
  const breaking = [];
  const added = [];
  const changed = [];
  const fixed = [];
  let hasCrossCuttingRuntime = false;

  for (const c of commits) {
    const isReleasable = c.breaking || Boolean(c.changelogNote) || !NON_RELEASABLE_TYPES.has(c.type);
    if (!isReleasable) continue;
    if (!c.packageScoped) {
      if (c.touchesRuntime) hasCrossCuttingRuntime = true;
      continue;
    }
    const text = c.changelogNote || c.summary;
    if (c.breaking) breaking.push(c.breakingNote || text);
    if (c.type === 'feat') added.push(text);
    else if (c.type === 'fix' || c.type === 'perf') fixed.push(text);
    else changed.push(text);
  }

  const lines = [`## [${version}] - ${dateIso}`];
  const pushGroup = (heading, items) => {
    const unique = [...new Set(items.filter(Boolean))];
    if (!unique.length) return;
    lines.push('', `### ${heading}`, '');
    for (const item of unique) lines.push(`- ${item}`);
  };

  pushGroup('Breaking Changes', breaking);
  pushGroup('Added', added);
  pushGroup('Changed', changed);
  pushGroup('Fixed', fixed);

  if (lines.length === 1) {
    const fallback = hasCrossCuttingRuntime
      ? 'Internal runtime and dependency maintenance updates.'
      : `Release ${version}.`;
    lines.push('', '### Changed', '', `- ${fallback}`);
  }

  return `${lines.join('\n')}\n`;
}

export function prependChangelog(existing, version, section) {
  const headingPrefix = `## [${version}]`;
  if (existing.split('\n').some(line => line.startsWith(headingPrefix))) return existing;
  const unreleased = /^## \[Unreleased\][^\n]*\n/m.exec(existing);
  if (unreleased) {
    const bodyStart = unreleased.index + unreleased[0].length;
    const nextHeading = existing.slice(bodyStart).search(/^## \[/m);
    const bodyEnd = nextHeading === -1 ? existing.length : bodyStart + nextHeading;
    const head = existing.slice(0, bodyStart);
    const entries = existing.slice(bodyStart, bodyEnd).trim();
    const rest = existing.slice(bodyEnd);
    const released = entries ? `${section.split('\n')[0]}\n\n${entries}\n` : section;
    return `${head}\n${released}${rest ? `\n${rest}` : ''}`;
  }
  const firstHeading = existing.search(/^## \[/m);
  if (firstHeading === -1) {
    const trimmed = existing.trimEnd();
    return trimmed ? `${trimmed}\n\n${section}` : `# Changelog\n\n${section}`;
  }
  return `${existing.slice(0, firstHeading)}${section}\n${existing.slice(firstHeading)}`;
}

function git(cwd, args) {
  return execFileSync('git', args, {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
}

function tryGit(cwd, args) {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}

export function findLastVersionCommit(repoRoot, pkgRelPath, currentVersion) {
  if (pkgRelPath === '.' || pkgRelPath === 'packages/mcp-payments') {
    const tagSha = tryGit(repoRoot, ['rev-parse', '--verify', '-q', `v${currentVersion}^{commit}`]);
    if (tagSha) return tagSha;
  }
  const pkgJsonRel = pkgRelPath === '.' ? 'package.json' : `${pkgRelPath}/package.json`;
  const shas = git(repoRoot, ['log', '--first-parent', '--format=%H', '--', pkgJsonRel])
    .split('\n')
    .filter(Boolean);
  for (let i = 0; i < shas.length; i++) {
    try {
      const content = git(repoRoot, ['show', `${shas[i]}:${pkgJsonRel}`]);
      const ver = JSON.parse(content).version;
      if (ver !== currentVersion) {
        return shas[i - 1] ?? null;
      }
    } catch {
      continue;
    }
  }
  return shas[shas.length - 1] ?? null;
}

function loadCommitFiles(repoRoot, shas) {
  const bySha = new Map();
  if (!shas.length) return bySha;
  const raw = git(repoRoot, ['show', '--no-renames', '--name-only', '--format=%x1e%H%x1f', ...shas]);
  for (const chunk of raw.split('\x1e')) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    const sep = trimmed.indexOf('\x1f');
    if (sep === -1) continue;
    const sha = trimmed.slice(0, sep).trim();
    const files = trimmed
      .slice(sep + 1)
      .split('\n')
      .map(f => f.trim())
      .filter(Boolean);
    bySha.set(sha, files);
  }
  return bySha;
}

export function collectCommits(repoRoot, pkgRelPath, sinceRef, subPaths = ['src', 'bin', 'examples', 'templates', 'package.json']) {
  const range = sinceRef ? `${sinceRef}..HEAD` : 'HEAD';
  const isHoistedSdk =
    pkgRelPath === 'packages/mcp-payments' &&
    existsSync(join(repoRoot, 'pnpm-workspace.yaml')) &&
    !existsSync(join(repoRoot, 'packages/mcp-payments/examples'));
  const pathSpecs = pkgRelPath === '.' ? [...subPaths] : subPaths.map(p => `${pkgRelPath}/${p}`);
  if (isHoistedSdk) {
    if (subPaths.includes('examples')) pathSpecs.push('examples');
    if (subPaths.includes('templates')) pathSpecs.push('templates');
  }
  const existingPaths = pathSpecs.filter(p => existsSync(join(repoRoot, p)));
  if (!existingPaths.length) return [];

  const raw = git(repoRoot, [
    'log',
    '--no-merges',
    range,
    '--format=%H%x1f%s%x1f%b%x1e',
    '--',
    ...existingPaths,
  ]);
  if (!raw) return [];
  const parsed = raw
    .split('\x1e')
    .map(entry => entry.trim())
    .filter(Boolean)
    .map(entry => {
      const [sha, subject, body = ''] = entry.split('\x1f');
      return parseCommit({sha, subject, body});
    })
    .filter(Boolean);

  if (pkgRelPath === '.' || !parsed.length) return parsed;

  const prefix = `${pkgRelPath}/`;
  const hoistedPrefixes = isHoistedSdk ? ['examples/', 'templates/'] : [];
  const filesBySha = loadCommitFiles(
    repoRoot,
    parsed.map(c => c.sha),
  );

  return parsed.map(commit => {
    const allFiles = filesBySha.get(commit.sha) ?? [];
    const pkgFiles = allFiles.filter(
      f => f.startsWith(prefix) || hoistedPrefixes.some(hp => f.startsWith(hp)),
    );
    const runtimePkgFiles = pkgFiles.filter(
      f => !NON_RUNTIME_FILE_RE.test(f.startsWith(prefix) ? f.slice(prefix.length) : f),
    );
    const hasPkgScope = Boolean(commit.scope && PKG_SCOPE_RE.test(commit.scope));
    const mostlyPkg = allFiles.length > 0 && pkgFiles.length / allFiles.length >= 0.5;
    return {
      ...commit,
      packageScoped: hasPkgScope || mostlyPkg || Boolean(commit.changelogNote),
      touchesRuntime: runtimePkgFiles.length > 0,
    };
  });
}

function readOptionalFile(filePath) {
  try {
    return readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function updateTemplateVersions(pkgRoot, nextVersion, depName = NPM_PKG) {
  const candidateDirs = [join(pkgRoot, 'templates'), join(pkgRoot, 'examples')];
  if (existsSync(join(pkgRoot, '../../pnpm-workspace.yaml'))) {
    candidateDirs.push(join(pkgRoot, '../../templates'), join(pkgRoot, '../../examples'));
  }
  const seen = new Set();
  for (const dirCandidate of candidateDirs) {
    const templatesDir = resolve(dirCandidate);
    if (seen.has(templatesDir)) continue;
    seen.add(templatesDir);
    let entries;
    try {
      entries = readdirSync(templatesDir, {withFileTypes: true});
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') continue;
      throw err;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = join(templatesDir, entry.name);
      const tplPkg = join(dir, 'package.json');
      const rawPkg = readOptionalFile(tplPkg);
      if (rawPkg !== null) {
        const parsed = JSON.parse(rawPkg);
        if (parsed.dependencies?.[depName]) {
          parsed.dependencies[depName] = `^${nextVersion}`;
          writeFileSync(tplPkg, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
        }
      }
    }
  }
}

export function applyProtoVersionBump(protoRoot, nextVersion, sdkRoot = null) {
  const pkgPath = join(protoRoot, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  pkg.version = nextVersion;
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  if (sdkRoot) {
    updateTemplateVersions(sdkRoot, nextVersion, PROTO_NPM_PKG);
  }
}

export function applyVersionBump(pkgRoot, nextVersion, changelogSection) {
  const pkgPath = join(pkgRoot, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  pkg.version = nextVersion;
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');

  const uaPath = join(pkgRoot, 'src/definitions.ts');
  const ua = readFileSync(uaPath, 'utf8');
  const nextUa = ua.replace(/lane-mcp-payments\/[^'"]+/, `lane-mcp-payments/${nextVersion}`);
  if (nextUa === ua) throw new Error(`Could not update LANE_USER_AGENT in ${uaPath}`);
  writeFileSync(uaPath, nextUa, 'utf8');

  updateTemplateVersions(pkgRoot, nextVersion);

  const changelogPath = join(pkgRoot, 'CHANGELOG.md');
  const existingChangelog = readOptionalFile(changelogPath) ?? '# Changelog\n';
  const nextChangelog = prependChangelog(existingChangelog, nextVersion, changelogSection);
  writeFileSync(changelogPath, nextChangelog, 'utf8');

  const workspaceYaml = join(pkgRoot, '../../pnpm-workspace.yaml');
  const workspaceChangelog = join(pkgRoot, '../../CHANGELOG.md');
  if (existsSync(workspaceYaml) && existsSync(workspaceChangelog)) {
    writeFileSync(workspaceChangelog, nextChangelog, 'utf8');
  }
}

function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const asJson = argv.includes('--json');
  const includeProto = argv.includes('--include-proto');
  const sinceArg = argv.find(a => a.startsWith('--since='))?.slice('--since='.length);
  const rootArg = argv.find(a => a.startsWith('--root='))?.slice('--root='.length);
  const dateArg = argv.find(a => a.startsWith('--date='))?.slice('--date='.length);
  const positional = argv.filter(a => !a.startsWith('--'));
  const target = positional[0] ?? 'auto';

  const pkgRoot = rootArg ? resolve(rootArg) : DEFAULT_ROOT;
  const repoRoot = git(pkgRoot, ['rev-parse', '--show-toplevel']);
  const pkgRelPath = relative(repoRoot, pkgRoot).replace(/\\/g, '/') || '.';
  const currentVersion = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')).version;
  const sinceRef = sinceArg ?? findLastVersionCommit(repoRoot, pkgRelPath, currentVersion);
  const commits = collectCommits(repoRoot, pkgRelPath, sinceRef);

  const protoRoot = resolve(pkgRoot, '../mcp-payments-proto');
  const hasProtoPkg = existsSync(join(protoRoot, 'package.json'));
  let currentProtoVersion = null;
  let nextProtoVersion = null;
  let protoBump = null;
  let protoCommits = [];
  if (hasProtoPkg) {
    const protoRelPath = relative(repoRoot, protoRoot).replace(/\\/g, '/');
    currentProtoVersion = JSON.parse(readFileSync(join(protoRoot, 'package.json'), 'utf8')).version;
    const protoSinceRef = sinceArg ?? findLastVersionCommit(repoRoot, protoRelPath, currentProtoVersion);
    protoCommits = collectCommits(repoRoot, protoRelPath, protoSinceRef, ['proto', 'src', 'package.json']);
    const detectedProtoBump = determineBump(protoCommits);
    protoBump = target === 'auto' ? detectedProtoBump : includeProto ? target : detectedProtoBump;
    nextProtoVersion = protoBump ? bumpSemver(currentProtoVersion, protoBump) : currentProtoVersion;
  }
  const protoHasChanges = Boolean(protoBump) && nextProtoVersion !== currentProtoVersion;

  const rank = {patch: 1, minor: 2, major: 3};
  const detectedBump = determineBump(commits);
  const combinedAutoBump =
    detectedBump && protoBump && rank[protoBump] && rank[detectedBump]
      ? rank[protoBump] > rank[detectedBump]
        ? protoBump
        : detectedBump
      : detectedBump ?? (protoBump ? 'patch' : null);
  const effectiveBump = target === 'auto' ? combinedAutoBump : target;
  const nextVersion = effectiveBump ? bumpSemver(currentVersion, effectiveBump) : currentVersion;
  const hasChanges = Boolean(effectiveBump) && nextVersion !== currentVersion;
  const dateIso = dateArg ?? new Date().toISOString().slice(0, 10);
  const changelogCommits = [...commits, ...protoCommits];
  const changelogSection = hasChanges ? formatChangelogSection(nextVersion, dateIso, changelogCommits) : '';

  if (protoHasChanges && !dryRun) {
    applyProtoVersionBump(protoRoot, nextProtoVersion, pkgRoot);
  }
  if (hasChanges && !dryRun) {
    applyVersionBump(pkgRoot, nextVersion, changelogSection);
  }

  const crossCuttingCommits = commits
    .filter(c => !c.packageScoped && c.touchesRuntime && (c.breaking || !NON_RELEASABLE_TYPES.has(c.type)))
    .map(c => ({sha: c.sha.slice(0, 12), summary: c.summary}));

  const report = {
    currentVersion,
    nextVersion,
    bump: effectiveBump,
    sinceRef,
    commitCount: commits.length,
    hasChanges,
    currentProtoVersion,
    nextProtoVersion,
    protoBump,
    protoHasChanges,
    dryRun,
    changelogSection,
    crossCuttingCommits,
  };

  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (!hasChanges && !protoHasChanges) {
    console.log(`No releasable commits since ${sinceRef?.slice(0, 12) ?? 'start'}; staying at ${currentVersion}.`);
  } else {
    console.log(`${dryRun ? '[dry-run] ' : ''}${currentVersion} -> ${nextVersion} (${effectiveBump}, ${commits.length} commit(s))`);
    if (protoHasChanges) {
      console.log(`proto: ${currentProtoVersion} -> ${nextProtoVersion} (${protoBump}, ${protoCommits.length} commit(s))`);
    }
    console.log(`\n${changelogSection}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2));
}
