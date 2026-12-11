/**
 * @file Startup configuration for the `mcp-use` starter template. Fails fast if `LANE_API_KEY` is missing or
 * `RESOURCE` uses an unsafe URL scheme.
 */

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const CLIENT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/** Validated runtime configuration required before the MCP server starts listening. */
export type TemplateConfig = {
  readonly port: number;
  readonly apiKey: string;
  readonly clientId?: string;
  readonly resource: URL;
};

/**
 * Reads and validates `LANE_API_KEY`, optional `LANE_CLIENT_ID`, optional `PORT` (default `3000`), and optional
 * `RESOURCE` (default `http://localhost:${port}/mcp`). Throws an actionable setup error when `LANE_API_KEY` is missing,
 * `LANE_CLIENT_ID` is malformed, or `RESOURCE` is not an `https:` URL (or `http:` on localhost).
 */
export function readTemplateConfig(env: Readonly<Record<string, string | undefined>> = process.env): TemplateConfig {
  const apiKey = env.LANE_API_KEY?.trim() ?? '';
  if (!apiKey) {
    throw new Error(
      'Missing LANE_API_KEY. Create an org and API key in the Lane Console (https://console.getonlane.com/onboarding?products=acceptance), enable sandbox or live payments under Payouts, and set LANE_API_KEY.',
    );
  }

  const rawClientId = env.LANE_CLIENT_ID?.trim();
  if (rawClientId && !CLIENT_ID_PATTERN.test(rawClientId)) {
    throw new Error(
      `Invalid LANE_CLIENT_ID "${rawClientId}": expected 1-128 characters of letters, digits, ".", "_" or "-".`,
    );
  }

  const rawPort = env.PORT?.trim();
  const port = rawPort === undefined || rawPort === '' ? 3000 : Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT "${rawPort}": expected an integer between 0 and 65535.`);
  }

  const rawResource = env.RESOURCE?.trim() || `http://localhost:${port}/mcp`;
  let resource: URL;
  try {
    resource = new URL(rawResource);
  } catch (cause) {
    throw new Error(`Invalid RESOURCE URL "${rawResource}". Set RESOURCE to a valid https URL (or http on localhost).`, {cause});
  }

  const host = resource.hostname.toLowerCase();
  const safe = resource.protocol === 'https:' || (resource.protocol === 'http:' && LOCAL_HOSTS.has(host));
  if (!safe) {
    throw new Error(`RESOURCE must use https, or http on localhost (got "${resource.href}").`);
  }

  return {port, apiKey, ...(rawClientId ? {clientId: rawClientId} : {}), resource};
}
