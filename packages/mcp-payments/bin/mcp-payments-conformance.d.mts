import type {ConformanceCheck, ConformanceDomain, ConformanceOptions, ConformanceReport} from '../dist/conformance.js';
import type {Provider} from '../dist/providers.js';
import type {LaneKeyPair} from '../dist/signing.js';

export type ConformanceCliArgs = {
  help: boolean;
  list: boolean;
  smoke: boolean;
  json: boolean;
  provider?: string;
  url?: string;
  services: string[];
  domain?: ConformanceDomain | 'all' | string;
  issuer?: string;
  clientId?: string;
  clientSecret?: string;
  headers: Record<string, string>;
  headersJson?: string;
  resource?: string;
  refusedClientId?: string;
  refusedClientSecret?: string;
  refusedHeaders: Record<string, string>;
  refusedHeadersJson?: string;
  signingKeyJwk?: string;
  wallet?: string;
  walletKeyJwk?: string;
};

export type ConformanceCliDeps = {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  env?: Readonly<Record<string, string | undefined>>;
  readFile?: (path: string) => string;
  runConformance?: (provider: Provider, options?: ConformanceOptions) => Promise<ConformanceCheck[]>;
  runSmokeChecks?: () => Promise<ConformanceReport>;
  fetchImpl?: typeof fetch;
  signingKeys?: LaneKeyPair | readonly LaneKeyPair[];
  walletKey?: LaneKeyPair;
  wallet?: Provider;
};

export function parseConformanceArgs(argv: readonly string[]): ConformanceCliArgs;
export function runConformanceCli(argv: readonly string[], deps?: ConformanceCliDeps): Promise<number>;
