import {mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {applyProtoVersionBump, applyVersionBump, prependChangelog} from './bump-version.mjs';

let root = '';

function write(rel: string, text: string): void {
  mkdirSync(join(root, rel, '..'), {recursive: true});
  writeFileSync(join(root, rel), text, 'utf8');
}

afterEach(() => {
  if (root) rmSync(root, {recursive: true, force: true});
});

describe('applyVersionBump', () => {
  it('moves the package version and the User-Agent version together', () => {
    root = mkdtempSync(join(tmpdir(), 'bump-version-'));
    write('package.json', JSON.stringify({name: '@getonlane/mcp-payments', version: '0.1.0'}));
    write('src/definitions.ts', "export const LANE_USER_AGENT = 'lane-mcp-payments/0.1.0';\n");

    applyVersionBump(root, '0.2.0', '## 0.2.0\n');

    expect(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version).toBe('0.2.0');
    expect(readFileSync(join(root, 'src/definitions.ts'), 'utf8')).toContain("'lane-mcp-payments/0.2.0'");
  });

  it('pins every template that exists to the new version', () => {
    root = mkdtempSync(join(tmpdir(), 'bump-version-'));
    write('package.json', JSON.stringify({name: '@getonlane/mcp-payments', version: '0.1.0'}));
    write('src/definitions.ts', "export const LANE_USER_AGENT = 'lane-mcp-payments/0.1.0';\n");
    const templates = readdirSync(join(__dirname, '../../templates'), {withFileTypes: true})
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    for (const name of templates) {
      write(`templates/${name}/package.json`, JSON.stringify({dependencies: {'@getonlane/mcp-payments': '^0.1.0'}}));
    }

    applyVersionBump(root, '0.2.0', '## 0.2.0\n');

    expect(templates.length).toBeGreaterThan(0);
    for (const name of templates) {
      const pkg = JSON.parse(readFileSync(join(root, `templates/${name}/package.json`), 'utf8'));
      expect(pkg.dependencies['@getonlane/mcp-payments']).toBe('^0.2.0');
    }
  });

  it('syncs the workspace root CHANGELOG and updates hoisted and nested template dependencies', () => {
    root = mkdtempSync(join(tmpdir(), 'bump-version-ws-'));
    write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
    write('CHANGELOG.md', '# Changelog\n\n## [0.1.0] - 2026-12-04\n');
    write('packages/mcp-payments/package.json', JSON.stringify({name: '@getonlane/mcp-payments', version: '0.1.0'}));
    write('packages/mcp-payments/src/definitions.ts', "export const LANE_USER_AGENT = 'lane-mcp-payments/0.1.0';\n");
    write('packages/mcp-payments/CHANGELOG.md', '# Changelog\n\n## [0.1.0] - 2026-12-04\n');
    write(
      'templates/mcp-use-server/package.json',
      JSON.stringify({dependencies: {'@getonlane/mcp-payments': '^0.1.0'}}),
    );
    write(
      'templates/multi-service-processor/package.json',
      JSON.stringify({dependencies: {'@getonlane/mcp-payments-proto': '^0.1.0'}}),
    );
    write(
      'packages/mcp-payments/templates/multi-service-processor/package.json',
      JSON.stringify({dependencies: {'@getonlane/mcp-payments-proto': '^0.1.0'}}),
    );
    write(
      'packages/mcp-payments-proto/package.json',
      JSON.stringify({name: '@getonlane/mcp-payments-proto', version: '0.1.0'}),
    );

    applyProtoVersionBump(join(root, 'packages/mcp-payments-proto'), '0.2.0', join(root, 'packages/mcp-payments'));
    applyVersionBump(join(root, 'packages/mcp-payments'), '0.2.0', '## [0.2.0] - 2026-12-10\n');

    expect(JSON.parse(readFileSync(join(root, 'packages/mcp-payments-proto/package.json'), 'utf8')).version).toBe('0.2.0');
    expect(
      JSON.parse(readFileSync(join(root, 'templates/mcp-use-server/package.json'), 'utf8'))
        .dependencies['@getonlane/mcp-payments'],
    ).toBe('^0.2.0');
    expect(
      JSON.parse(readFileSync(join(root, 'templates/multi-service-processor/package.json'), 'utf8'))
        .dependencies['@getonlane/mcp-payments-proto'],
    ).toBe('^0.2.0');
    expect(
      JSON.parse(readFileSync(join(root, 'packages/mcp-payments/templates/multi-service-processor/package.json'), 'utf8'))
        .dependencies['@getonlane/mcp-payments-proto'],
    ).toBe('^0.2.0');
    expect(readFileSync(join(root, 'CHANGELOG.md'), 'utf8')).toContain('## [0.2.0] - 2026-12-10');
  });
});

describe('prependChangelog', () => {
  const generated = '## [0.3.0] - 2026-12-15\n\n### Changed\n\n- Sync MCP Payments from monorepo\n';

  it('moves the Unreleased entries under the new version and keeps an empty Unreleased heading above it', () => {
    const existing = '# Changelog\n\nIntro.\n\n## [Unreleased]\n\n### Breaking\n\n- The handoff lists wallets.\n\n## [0.2.0] - 2026-12-11\n\n- Older.\n';

    expect(prependChangelog(existing, '0.3.0', generated)).toBe(
      '# Changelog\n\nIntro.\n\n## [Unreleased]\n\n## [0.3.0] - 2026-12-15\n\n### Breaking\n\n- The handoff lists wallets.\n\n## [0.2.0] - 2026-12-11\n\n- Older.\n',
    );
  });

  it('writes the generated section under an Unreleased heading that holds no entries', () => {
    const existing = '# Changelog\n\n## [Unreleased]\n\n## [0.2.0] - 2026-12-11\n\n- Older.\n';

    expect(prependChangelog(existing, '0.3.0', generated)).toBe(
      `# Changelog\n\n## [Unreleased]\n\n${generated}\n## [0.2.0] - 2026-12-11\n\n- Older.\n`,
    );
  });

  it('promotes only the first Unreleased section, when it is the last section of the file', () => {
    const existing = '# Changelog\n\n## [Unreleased]\n\n- Only entry.\n';

    expect(prependChangelog(existing, '0.3.0', generated)).toBe('# Changelog\n\n## [Unreleased]\n\n## [0.3.0] - 2026-12-15\n\n- Only entry.\n');
  });

  it('changes nothing when the version already has a section', () => {
    const existing = '# Changelog\n\n## [Unreleased]\n\n## [0.3.0] - 2026-12-15\n\n- Done.\n';

    expect(prependChangelog(existing, '0.3.0', generated)).toBe(existing);
  });

  it('prepends the generated section before the first release when there is no Unreleased heading', () => {
    const existing = '# Changelog\n\n## [0.2.0] - 2026-12-11\n\n- Older.\n';

    expect(prependChangelog(existing, '0.3.0', generated)).toBe(`# Changelog\n\n${generated}\n## [0.2.0] - 2026-12-11\n\n- Older.\n`);
  });
});
