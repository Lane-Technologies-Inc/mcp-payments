/**
 * @file Startup configuration for the rec court MCP template. Validates Lane payments credentials along with optional
 * live Rec.us API and Browser Use v4 backend settings.
 */

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const CLIENT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const TRUTHY_VALUES = new Set(['1', 'true', 'yes', 'on']);

/** Default public-courts REST API origin. */
export const DEFAULT_REC_API_BASE = 'https://api.rec.us';

/** Default parks organization slug queried against the Rec.us API. */
export const DEFAULT_REC_ORG_SLUG = 'san-francisco-rec-park';

/** Default Browser Use Cloud v4 API origin. */
export const DEFAULT_BROWSER_USE_API_BASE = 'https://api.browser-use.com/api/v4';

/** Validated Rec.us API backend configuration. */
export type RecApiConfig = {
  readonly apiBase: URL;
  readonly orgSlug: string;
  readonly regionId?: string;
  readonly email?: string;
  readonly password?: string;
  readonly firebaseApiKey?: string;
  readonly idToken?: string;
  readonly refreshToken?: string;
  readonly localId?: string;
  readonly cdpUrl?: string;
  readonly paymentMethodId?: string;
  readonly commitBooking: boolean;
  readonly holdOnly: boolean;
};

/** Validated Browser Use Cloud v4 backend configuration. */
export type BrowserUseConfig = {
  readonly apiKey: string;
  readonly apiBase: URL;
  readonly profileId?: string;
  readonly model?: string;
  readonly maxCostUsd: number;
};

/** Validated runtime configuration required before the rec court MCP server starts listening. */
export type RecCourtConfig = {
  readonly port: number;
  readonly apiKey?: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly webhookSecret?: string;
  readonly resource: URL;
  readonly rec: RecApiConfig;
  readonly browserUse?: BrowserUseConfig;
};

function parseSafeUrl(raw: string, envName: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch (cause) {
    throw new Error(`Invalid ${envName} URL "${raw}". Set ${envName} to a valid https URL (or http on localhost).`, {
      cause,
    });
  }
  const host = parsed.hostname.toLowerCase();
  const safe = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && LOCAL_HOSTS.has(host));
  if (!safe) {
    throw new Error(`${envName} must use https, or http on localhost (got "${parsed.href}").`);
  }
  return parsed;
}

function parseSafeCdpUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch (cause) {
    throw new Error(`Invalid REC_CDP_URL "${raw}". Expected http(s) or ws(s) CDP endpoint URL.`, {cause});
  }
  const host = parsed.hostname.toLowerCase();
  const safe =
    parsed.protocol === 'wss:' ||
    parsed.protocol === 'https:' ||
    ((parsed.protocol === 'ws:' || parsed.protocol === 'http:') && LOCAL_HOSTS.has(host));
  if (!safe) {
    throw new Error(`REC_CDP_URL must use wss/https, or ws/http on localhost (got "${parsed.href}").`);
  }
  return parsed.href.replace(/\/+$/, '');
}

function isTruthy(raw: string | undefined): boolean {
  return TRUTHY_VALUES.has((raw ?? '').trim().toLowerCase());
}

/**
 * Reads and validates Lane MCP payment settings (`LANE_API_KEY`, `LANE_CLIENT_ID`, `LANE_WEBHOOK_SECRET`, `PORT`,
 * `RESOURCE`), live Rec.us API settings (`REC_API_BASE`, `REC_ORG_SLUG`, `REC_REGION_ID`, `REC_EMAIL`, `REC_PASSWORD`,
 * `REC_FIREBASE_API_KEY`, `REC_ID_TOKEN`, `REC_REFRESH_TOKEN`, `REC_LOCAL_ID`, `REC_COMMIT_BOOKING`, `REC_HOLD_ONLY`),
 * and optional Browser Use v4 settings (`BROWSER_USE_API_KEY`, `BROWSER_USE_API_BASE`, `BROWSER_USE_PROFILE_ID`,
 * `BROWSER_USE_MODEL`, `BROWSER_USE_MAX_COST_USD`).
 */
export function readTemplateConfig(env: Readonly<Record<string, string | undefined>> = process.env): RecCourtConfig {
  const apiKey = env.LANE_API_KEY?.trim() || undefined;
  const rawClientId = env.LANE_CLIENT_ID?.trim() || undefined;
  const rawClientSecret = env.LANE_CLIENT_SECRET?.trim() || undefined;

  if ((rawClientId && !rawClientSecret && !apiKey) || (!rawClientId && rawClientSecret)) {
    throw new Error('Set both LANE_CLIENT_ID and LANE_CLIENT_SECRET together (or set LANE_API_KEY).');
  }
  if (!apiKey && !(rawClientId && rawClientSecret)) {
    throw new Error(
      'Missing LANE_CLIENT_ID/LANE_CLIENT_SECRET or LANE_API_KEY. Create an org and credentials in the Lane Console (https://console.getonlane.com/onboarding?products=acceptance), enable sandbox or live payments under Payouts, and configure your credentials.',
    );
  }

  if (rawClientId && !CLIENT_ID_PATTERN.test(rawClientId)) {
    throw new Error(
      `Invalid LANE_CLIENT_ID "${rawClientId}": expected 1-128 characters of letters, digits, ".", "_" or "-".`,
    );
  }

  const rawWebhookSecret = env.LANE_WEBHOOK_SECRET?.trim();
  if (rawWebhookSecret && !rawWebhookSecret.startsWith('whsec_')) {
    throw new Error('Invalid LANE_WEBHOOK_SECRET: expected a Standard Webhooks secret prefixed with "whsec_".');
  }

  const rawPort = env.PORT?.trim();
  const port = rawPort === undefined || rawPort === '' ? 3000 : Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT "${rawPort}": expected an integer between 0 and 65535.`);
  }

  const rawResource = env.RESOURCE?.trim() || `http://localhost:${port}/mcp`;
  const resource = parseSafeUrl(rawResource, 'RESOURCE');

  const recApiBase = parseSafeUrl(env.REC_API_BASE?.trim() || DEFAULT_REC_API_BASE, 'REC_API_BASE');
  const recOrgSlug = env.REC_ORG_SLUG?.trim() || DEFAULT_REC_ORG_SLUG;
  const recRegionId = env.REC_REGION_ID?.trim() || undefined;
  const recEmail = env.REC_EMAIL?.trim() || undefined;
  const recPassword = env.REC_PASSWORD || undefined;
  const recFirebaseApiKey = env.REC_FIREBASE_API_KEY?.trim() || undefined;
  const recIdToken = env.REC_ID_TOKEN?.trim() || undefined;
  const recRefreshToken = env.REC_REFRESH_TOKEN?.trim() || undefined;
  const recLocalId = env.REC_LOCAL_ID?.trim() || undefined;
  const rawCdpUrl = env.REC_CDP_URL?.trim();
  const recCdpUrl = rawCdpUrl ? parseSafeCdpUrl(rawCdpUrl) : undefined;
  const recPaymentMethodId = env.REC_PAYMENT_METHOD_ID?.trim() || undefined;

  if ((recEmail && !recPassword) || (!recEmail && recPassword)) {
    throw new Error('Set both REC_EMAIL and REC_PASSWORD together, or omit both to use read-only or token mode.');
  }

  const rec: RecApiConfig = {
    apiBase: recApiBase,
    orgSlug: recOrgSlug,
    ...(recRegionId ? {regionId: recRegionId} : {}),
    ...(recEmail ? {email: recEmail} : {}),
    ...(recPassword ? {password: recPassword} : {}),
    ...(recFirebaseApiKey ? {firebaseApiKey: recFirebaseApiKey} : {}),
    ...(recIdToken ? {idToken: recIdToken} : {}),
    ...(recRefreshToken ? {refreshToken: recRefreshToken} : {}),
    ...(recLocalId ? {localId: recLocalId} : {}),
    ...(recCdpUrl ? {cdpUrl: recCdpUrl} : {}),
    ...(recPaymentMethodId ? {paymentMethodId: recPaymentMethodId} : {}),
    commitBooking: isTruthy(env.REC_COMMIT_BOOKING),
    holdOnly: isTruthy(env.REC_HOLD_ONLY),
  };

  const browserUseApiKey = env.BROWSER_USE_API_KEY?.trim() || undefined;
  let browserUse: BrowserUseConfig | undefined;
  if (browserUseApiKey) {
    const browserUseApiBase = parseSafeUrl(
      env.BROWSER_USE_API_BASE?.trim() || DEFAULT_BROWSER_USE_API_BASE,
      'BROWSER_USE_API_BASE',
    );
    const rawMaxCost = env.BROWSER_USE_MAX_COST_USD?.trim();
    const maxCostUsd = rawMaxCost === undefined || rawMaxCost === '' ? 1 : Number(rawMaxCost);
    if (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0) {
      throw new Error(`Invalid BROWSER_USE_MAX_COST_USD "${rawMaxCost}": expected a positive number.`);
    }
    const profileId = env.BROWSER_USE_PROFILE_ID?.trim() || undefined;
    const model = env.BROWSER_USE_MODEL?.trim() || undefined;
    browserUse = {
      apiKey: browserUseApiKey,
      apiBase: browserUseApiBase,
      ...(profileId ? {profileId} : {}),
      ...(model ? {model} : {}),
      maxCostUsd,
    };
  }

  return {
    port,
    ...(apiKey ? {apiKey} : {}),
    ...(rawClientId ? {clientId: rawClientId} : {}),
    ...(rawClientSecret ? {clientSecret: rawClientSecret} : {}),
    ...(rawWebhookSecret ? {webhookSecret: rawWebhookSecret} : {}),
    resource,
    rec,
    ...(browserUse ? {browserUse} : {}),
  };
}
