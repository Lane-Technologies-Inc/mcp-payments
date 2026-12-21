/** @file Local CLI environment selection shared by doctor and try. */
import {existsSync, readFileSync} from 'node:fs';
import {parseEnv} from 'node:util';

/** Choose an existing local credentials file, defaulting to .env for a new server. */
export function detectEnvFile(): string {
  return ['.env', '.env.local', '.dev.vars', '.env.development.local', '.env.development'].find(file => existsSync(file)) ?? '.env';
}

/** Read without mutating process.env. Explicit shell variables take precedence. */
export function loadEnv(file?: string): NodeJS.ProcessEnv {
  const selected = file ?? detectEnvFile();
  if (!file && !existsSync(selected)) return process.env;
  return {...parseEnv(readFileSync(selected, 'utf8')), ...process.env};
}
