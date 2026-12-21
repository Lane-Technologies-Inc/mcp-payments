export class SetupError extends Error {}
export function setup(argv: string[], options?: {
  cwd?: string;
  fetchImpl?: typeof fetch;
  wait?: (ms: number) => Promise<void>;
}): Promise<void>;
