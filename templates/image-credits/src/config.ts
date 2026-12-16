/**
 * @file Startup configuration for the `mcp-use` starter template. Fails fast if `LANE_CLIENT_ID` or
 * `LANE_CLIENT_SECRET` is missing or `RESOURCE` uses an unsafe URL scheme.
 */

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const CLIENT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/** Validated runtime configuration required before the MCP server starts listening. */
export type TemplateConfig = {
  readonly port: number;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly resource: URL;
  readonly host?: string;
  readonly demoToken?: string;
};

/**
 * Reads and validates `LANE_CLIENT_ID`, `LANE_CLIENT_SECRET`, optional `PORT` (default `3000`), optional
 * `RESOURCE` (default `http://localhost:${port}/mcp`), optional `HOST` (default `0.0.0.0` when `RESOURCE` is not on
 * localhost, so a hosted deployment is reachable), and optional sandbox-only `DEMO_TOKEN`. Throws an actionable
 * setup error when `LANE_CLIENT_ID` or `LANE_CLIENT_SECRET` is missing, `LANE_CLIENT_ID` is malformed, or `RESOURCE`
 * is not an `https:` URL (or `http:` on localhost).
 */
export function readTemplateConfig(env: Readonly<Record<string, string | undefined>> = process.env): TemplateConfig {
  const clientId = env.LANE_CLIENT_ID?.trim() ?? '';
  if (!clientId) {
    throw new Error(
      'Missing LANE_CLIENT_ID. Create a server credential in the Lane Console (https://console.getonlane.com/keys) and set LANE_CLIENT_ID and LANE_CLIENT_SECRET.',
    );
  }
  if (!CLIENT_ID_PATTERN.test(clientId)) {
    throw new Error(
      `Invalid LANE_CLIENT_ID "${clientId}": expected 1-128 characters of letters, digits, ".", "_" or "-".`,
    );
  }

  const clientSecret = env.LANE_CLIENT_SECRET?.trim() ?? '';
  if (!clientSecret) {
    throw new Error(
      'Missing LANE_CLIENT_SECRET. Create a server credential in the Lane Console (https://console.getonlane.com/keys) and set LANE_CLIENT_ID and LANE_CLIENT_SECRET.',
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

  const resourceHost = resource.hostname.toLowerCase();
  const safe = resource.protocol === 'https:' || (resource.protocol === 'http:' && LOCAL_HOSTS.has(resourceHost));
  if (!safe) {
    throw new Error(`RESOURCE must use https, or http on localhost (got "${resource.href}").`);
  }

  const host = env.HOST?.trim() || (LOCAL_HOSTS.has(resourceHost) ? undefined : '0.0.0.0');
  const demoToken = env.DEMO_TOKEN?.trim();
  return {port, clientId, clientSecret, resource, ...(host ? {host} : {}), ...(demoToken ? {demoToken} : {})};
}
