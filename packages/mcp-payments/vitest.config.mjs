import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {defineConfig} from 'vitest/config';

const fromRoot = rel => fileURLToPath(new URL(rel, import.meta.url));
const isHoistedWorkspace =
  existsSync(fromRoot('../../pnpm-workspace.yaml')) && !existsSync(fromRoot('./examples'));

export default defineConfig({
  ...(isHoistedWorkspace ? {root: fromRoot('../..')} : {}),
  resolve: {
    alias: [
      {find: /^@getonlane\/mcp-payments\/conformance$/, replacement: fromRoot('./src/conformance.ts')},
      {find: /^@getonlane\/mcp-payments$/, replacement: fromRoot('./src/index.ts')},
    ],
  },
  test: {
    include: isHoistedWorkspace
      ? [
          'packages/mcp-payments/src/**/*.test.ts',
          'packages/mcp-payments/bin/**/*.test.ts',
          '.github/scripts/**/*.test.ts',
          'templates/**/*.test.ts',
          'examples/**/*.test.ts',
        ]
      : ['src/**/*.test.ts', 'bin/**/*.test.ts', '.github/scripts/**/*.test.ts', 'templates/**/*.test.ts', 'examples/**/*.test.ts'],
  },
});
