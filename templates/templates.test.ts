import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';

const TEMPLATES = ['nda-draft', 'document-translation', 'accessibility-audit', 'logo-design', 'image-credits', 'court-reservation', 'saas-subscription'];
const SHARED = ['src/caller.ts', 'src/caller.test.ts', 'src/config.ts', 'src/config.test.ts', 'tsconfig.json', '.gitignore'];
const root = new URL('./', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const WORKFLOW = new URL('../../../.github/workflows/mirror-mcp-payments-templates.yml', root);

describe('the merchant templates', () => {
  it('are exactly the seven scenario templates', () => {
    const dirs = readdirSync(root, {withFileTypes: true}).filter((e) => e.isDirectory() && e.name !== 'node_modules').map((e) => e.name);
    expect(dirs.sort()).toEqual([...TEMPLATES].sort());
  });

  it('share one caller, one config and one TypeScript build', () => {
    for (const file of SHARED) {
      const first = read(`${TEMPLATES[0]}/${file}`);
      for (const name of TEMPLATES) expect(read(`${name}/${file}`), `${name}/${file}`).toBe(first);
    }
  });

  it('each build and start the way Manufact runs them, on the published SDK', () => {
    for (const name of TEMPLATES) {
      const pkg = JSON.parse(read(`${name}/package.json`)) as {
        name: string;
        private: boolean;
        engines: {node: string};
        scripts: Record<string, string>;
        dependencies: Record<string, string>;
      };
      expect(pkg.name).toBe(`lane-${name}-example`);
      expect(pkg.private).toBe(true);
      expect(pkg.engines.node).toBe('>=22.14.0');
      expect(pkg.scripts).toMatchObject({build: 'tsc -p tsconfig.json', start: 'node dist/server.js', dev: 'node --import tsx src/server.ts'});
      expect(pkg.dependencies['@getonlane/mcp-payments']).toMatch(/^\^\d+\.\d+\.\d+$/);
      expect(Object.values(pkg.dependencies).some((v) => v.startsWith('workspace:'))).toBe(false);
      expect(existsSync(new URL(`${name}/package-lock.json`, root))).toBe(false);
      expect(read(`${name}/src/server.ts`)).toContain(`new MCPServer({name: '${name}'`);
    }
  });

  it('each document the zero-config sandbox run and the Manufact deploy', () => {
    for (const name of TEMPLATES) {
      const readme = read(`${name}/README.md`);
      for (const part of ['## Run it in sandbox', '## Deploy on Manufact', 'npx @mcp-use/cli deploy', 'LANE_CLIENT_ID', 'LANE_CLIENT_SECRET', 'RESOURCE', 'DEMO_TOKEN', 'callerFromVerifiedToken']) {
        expect(readme, `${name}/README.md`).toContain(part);
      }
    }
  });

  it('each add the server URL in the Console after each deploy and turn on sandbox payments under Payments', () => {
    for (const name of TEMPLATES) {
      const readme = read(`${name}/README.md`);
      expect(readme.split('**Add the server URL in the Console.**').length - 1, `${name}/README.md`).toBe(2);
      expect(readme, `${name}/README.md`).toContain('### Pay from a local run');
      expect(readme, `${name}/README.md`).toContain('in the Console under **Payments**');
      expect(readme, `${name}/README.md`).not.toContain('**Payouts**');
    }
    expect(read('README.md')).not.toContain('**Payouts**');
    expect(read('README.md')).toContain('Add the server URL');
  });

  it.skipIf(!existsSync(WORKFLOW))('each have a mirror job in the Manufact workflow', () => {
    const workflow = readFileSync(WORKFLOW, 'utf8');
    const listed = [...workflow.matchAll(/- template: ([a-z-]+)\n\s+repo_var: (MANUFACT_REPO_[A-Z_]+)/g)].map((m) => [m[1], m[2]]);
    expect(listed).toEqual(TEMPLATES.map((name) => [name, `MANUFACT_REPO_${name.toUpperCase().replaceAll('-', '_')}`]));
  });
});
