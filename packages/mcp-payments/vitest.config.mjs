import {fileURLToPath} from 'node:url';
import {defineConfig} from 'vitest/config';

const fromRoot = rel => fileURLToPath(new URL(rel, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      {find: /^@getonlane\/mcp-payments\/conformance$/, replacement: fromRoot('./src/conformance.ts')},
      {find: /^@getonlane\/mcp-payments$/, replacement: fromRoot('./src/index.ts')},
    ],
  },
  test: {
    include: ['src/**/*.test.ts', 'bin/**/*.test.ts', '.github/scripts/**/*.test.ts', 'templates/**/*.test.ts', 'examples/**/*.test.ts'],
  },
});
