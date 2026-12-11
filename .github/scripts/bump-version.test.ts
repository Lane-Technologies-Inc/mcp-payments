import {mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {applyProtoVersionBump, applyVersionBump} from './bump-version.mjs';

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
