/**
 * @file The shared runtime of the conformance suites: the run context, the check runner and the report.
 */

import type {Transport} from '@connectrpc/connect';
import type {McpToolResult} from '../lib/common.js';
import {refusalCodeCodec} from '../lib/proto.js';
import type {processorClients} from '../transport/connect.js';
import type {Provider} from '../transport/providers.js';
import type {ConformanceCheck, ConformanceOptions, ConformanceReport} from './specs.js';

/** A response in the wire form: its `outcome` member. */
export type Outcome = {outcome: {case: string | undefined; value?: unknown}};

/** A service client whose methods take and answer any message. */
export type Plainly = Record<string, (request: unknown) => Promise<Outcome>>;

/**
 * The runtime of one run of the processor suite. `activeDeclared` holds the declared services in scope. `run` is a
 * short id that keeps the ids of one run apart from every other run.
 */
export type ConformanceContext = {
  readonly provider: Provider;
  readonly options: ConformanceOptions;
  readonly resource: URL;
  readonly processorIssuer: string;
  readonly transport: Transport;
  readonly activeDeclared: ReadonlySet<string>;
  readonly run: string;
  readonly raw: Record<string, Plainly>;
  readonly rpc: ReturnType<typeof processorClients>;
};

/** The failure of one check, whose message is the detail of its result. */
export class CheckFailed extends Error {}

/** Skips one check, because the target lacks an option or an optional capability that it needs. */
export class CheckUnsupported extends Error {}

/** Asserts `ok` or throws `CheckFailed(detail)`. */
export const expectThat = (ok: boolean, detail: string): void => {
  if (!ok) throw new CheckFailed(detail);
};

/** Answers the string `code` of a thrown SDK error, else `undefined`. */
export const codeOf = (err: unknown): string | undefined => {
  const code = (err as {code?: unknown} | null)?.code;
  return typeof code === 'string' ? code : undefined;
};

/** Answers the JSON body of an MCP tool result: `structuredContent`, else the JSON of its first text block. */
export const payloadOf = (r: McpToolResult): Record<string, unknown> =>
  r.structuredContent ?? (JSON.parse(r.content[0]?.text ?? '{}') as Record<string, unknown>);

/** Formats a protobuf `Outcome` as its `case` string or `refusal:<code>`. */
export const caseOf = (res: Outcome): string => {
  if (res.outcome.case !== 'refusal') return String(res.outcome.case);
  const raw = (res.outcome.value as {code: number | string}).code;
  const code = typeof raw === 'number' ? refusalCodeCodec.fromProto(raw, 'refusal.code') : raw;
  return `refusal:${code}`;
};

/** Runs one check when every service it needs is declared, and answers its result. */
export async function runCheck(
  name: string,
  needs: readonly string[],
  declared: ReadonlySet<string>,
  run: () => Promise<void>,
): Promise<ConformanceCheck> {
  const missing = needs.filter((s) => !declared.has(s));
  if (missing.length > 0) return {name, status: 'unsupported', detail: `the processor does not declare ${missing.join(', ')}`};
  try {
    await run();
    return {name, status: 'passed'};
  } catch (err) {
    if (err instanceof CheckUnsupported) return {name, status: 'unsupported', detail: err.message};
    return {
      name,
      status: 'failed',
      detail: err instanceof CheckFailed ? err.message : err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    };
  }
}

/** Sums up check results. The report is `ok` when nothing failed and at least one check passed. */
export function summarizeChecks(checks: readonly ConformanceCheck[], services: readonly string[]): ConformanceReport {
  const passed = checks.filter((c) => c.status === 'passed').length;
  const failed = checks.filter((c) => c.status === 'failed').length;
  const unsupported = checks.filter((c) => c.status === 'unsupported').length;
  return {
    ok: failed === 0 && passed > 0,
    passed,
    failed,
    unsupported,
    services,
    checks,
  };
}
