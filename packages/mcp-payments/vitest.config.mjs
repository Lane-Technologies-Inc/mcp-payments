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
      {find: /^@getonlane\/mcp-payments\/providers\/conformance$/, replacement: fromRoot('./src/conformance.ts')},
      {find: /^@getonlane\/mcp-payments\/providers$/, replacement: fromRoot('./src/providers.ts')},
      {find: /^@getonlane\/mcp-payments\/quote$/, replacement: fromRoot('./src/quote.ts')},
      {find: /^@getonlane\/mcp-payments\/signing$/, replacement: fromRoot('./src/signing.ts')},
      {find: /^@getonlane\/mcp-payments\/ap2$/, replacement: fromRoot('./src/ap2.ts')},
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
