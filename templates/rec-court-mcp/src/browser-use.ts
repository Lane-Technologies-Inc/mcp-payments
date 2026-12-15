/**
 * @file Zero-dependency Browser Use Cloud v4 (`https://api.browser-use.com/api/v4`) and Chrome DevTools Protocol (CDP)
 * client for acquiring live Rec.us Firebase sessions from local or hosted Chromium and completing held checkouts on
 * `https://www.rec.us/cart/checkout`. Always disables CAPTCHA solving, uses run-scoped `secretBindings` locked to
 * `rec.us`, and never handles raw card PAN or CVC data.
 */

import {DEFAULT_BROWSER_USE_API_BASE} from './config.js';
import {REC_CHECKOUT_URL, REC_LOCATIONS_URL, REC_PAYMENT_METHODS_URL, type RecSession} from './rec-api.js';

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_RUN_TIMEOUT_MS = 120_000;
const DEFAULT_CDP_TIMEOUT_MS = 20_000;
const MIN_HOLD_SECONDS = 90;
const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'cancelled']);

/** Hosted browser session handle returned by `POST /api/v4/browsers`. */
export type HostedBrowserSession = {
  readonly id: string;
  readonly status: string;
  readonly cdpUrl: string;
  readonly liveUrl: string | null;
  readonly timeoutAt: string;
};

/** Interactive Browser Use setup handle returned when a human must sign in or add a card on file directly on Rec.us. */
export type InteractiveSetupSession = {
  readonly browserId: string;
  readonly liveUrl: string | null;
  readonly targetUrl: string;
  readonly timeoutAt: string;
};

/** Options for creating a hosted browser session. */
export type CreateBrowserOptions = {
  readonly profileId?: string;
  readonly timeoutMinutes?: number;
  readonly metadata?: Readonly<Record<string, string>>;
};

/** Terminal status reported by Browser Use v4 runs. */
export type BrowserUseRunStatus = 'queued' | 'dispatching' | 'running' | 'completed' | 'failed' | 'cancelled';

/** Structured outcome returned from a Rec.us `/cart/checkout` Browser Use run. */
export type RecCheckoutRunOutcome = {
  readonly runId: string;
  readonly status: BrowserUseRunStatus;
  readonly signedIn: boolean;
  readonly reachedPaymentStep: boolean;
  readonly shownTotalCents: number | null;
  readonly holdSecondsLeft: number | null;
  readonly savedPaymentMethodAvailable: boolean;
  readonly payCommitted: boolean;
  readonly bookingConfirmed: boolean;
  readonly rehearsed: boolean;
  readonly refusalReason: string | null;
};

/** Result of extracting a Firebase `RecSession` from Chromium over CDP or Browser Use. */
export type RecSessionExtractionResult =
  | {readonly ok: true; readonly session: RecSession; readonly pageUrl: string}
  | {readonly ok: false; readonly reason: string; readonly pageUrl?: string};

/** Inputs for completing or rehearsing a held Rec.us checkout via Browser Use v4. */
export type CompleteRecCheckoutInput = {
  readonly orderId: string;
  readonly venueName: string;
  readonly courtNumber: string;
  readonly date: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly approvedAmountCents: number;
  readonly commit: boolean;
  readonly profileId?: string;
  readonly email?: string;
  readonly password?: string;
  readonly model?: string;
  readonly maxCostUsd?: number;
};

/** Minimal WebSocket contract compatible with Node 22 global `WebSocket` and unit test stubs. */
export type CdpSocketLike = {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void;
  removeEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: unknown) => void): void;
};

/** Options for extracting a Rec.us Firebase session over Chrome DevTools Protocol. */
export type ExtractCdpSessionOptions = {
  readonly fetchImpl?: typeof fetch;
  readonly webSocketFactory?: (url: string) => CdpSocketLike;
  readonly timeoutMs?: number;
  readonly navigateIfNeeded?: boolean;
};

/** Constructor options for `BrowserUseClient`. */
export type BrowserUseClientOptions = {
  readonly apiKey: string;
  readonly apiBase?: string | URL;
  readonly profileId?: string;
  readonly model?: string;
  readonly maxCostUsd?: number;
  readonly pollIntervalMs?: number;
  readonly runTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly webSocketFactory?: (url: string) => CdpSocketLike;
  readonly sleep?: (ms: number) => Promise<void>;
};

/** Error raised when Browser Use Cloud or CDP fails or times out. */
export class BrowserUseError extends Error {
  readonly status: number;

  constructor(message: string, status: number = 0, cause?: unknown) {
    super(message, cause !== undefined ? {cause} : undefined);
    this.name = 'BrowserUseError';
    this.status = status;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const FIREBASE_SESSION_READ_EXPRESSION = `(async () => {
  const fromCandidate = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    const sts = raw.stsTokenManager && typeof raw.stsTokenManager === 'object' ? raw.stsTokenManager : null;
    const idToken = typeof sts?.accessToken === 'string' && sts.accessToken ? sts.accessToken : (typeof raw.accessToken === 'string' ? raw.accessToken : '');
    if (!idToken) return null;
    const refreshToken = typeof sts?.refreshToken === 'string' ? sts.refreshToken : (typeof raw.refreshToken === 'string' ? raw.refreshToken : '');
    const expRaw = Number(sts?.expirationTime ?? raw.expirationTime ?? 0);
    const expiresAtMs = Number.isFinite(expRaw) && expRaw > 0 ? expRaw : Date.now() + 3000000;
    return {
      idToken,
      refreshToken,
      localId: typeof raw.uid === 'string' ? raw.uid : '',
      email: typeof raw.email === 'string' ? raw.email : '',
      expiresAtMs,
      firebaseApiKey: typeof raw.apiKey === 'string' && raw.apiKey ? raw.apiKey : undefined,
    };
  };

  try {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('firebaseLocalStorageDb');
      req.onerror = () => reject(req.error || new Error('indexedDB open failed'));
      req.onsuccess = () => resolve(req.result);
    });
    if (db.objectStoreNames.contains('firebaseLocalStorage')) {
      const rows = await new Promise((resolve, reject) => {
        const tx = db.transaction('firebaseLocalStorage', 'readonly');
        const store = tx.objectStore('firebaseLocalStorage');
        const req = store.getAll();
        req.onerror = () => reject(req.error || new Error('indexedDB read failed'));
        req.onsuccess = () => resolve(req.result || []);
      });
      db.close();
      for (const row of rows) {
        const parsed = fromCandidate(row && typeof row === 'object' && 'value' in row ? row.value : row);
        if (parsed) return {ok: true, session: parsed, pageUrl: location.href};
      }
    } else {
      db.close();
    }
  } catch (err) {
    void err;
  }

  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith('firebase:authUser:')) continue;
      const parsed = fromCandidate(JSON.parse(localStorage.getItem(key) || 'null'));
      if (parsed) return {ok: true, session: parsed, pageUrl: location.href};
    }
  } catch (err) {
    void err;
  }

  return {ok: false, reason: 'not_signed_in', pageUrl: location.href};
})()`;

const CHECKOUT_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'signed_in',
    'reached_payment_step',
    'shown_total_cents',
    'hold_seconds_left',
    'saved_payment_method_available',
    'pay_committed',
    'booking_confirmed',
    'refusal_reason',
  ],
  properties: {
    signed_in: {type: 'boolean'},
    reached_payment_step: {type: 'boolean'},
    shown_total_cents: {type: ['integer', 'null']},
    hold_seconds_left: {type: ['integer', 'null']},
    saved_payment_method_available: {type: 'boolean'},
    pay_committed: {type: 'boolean'},
    booking_confirmed: {type: 'boolean'},
    refusal_reason: {type: ['string', 'null']},
  },
};

const SIGN_IN_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['signed_in', 'auth_method', 'refusal_reason'],
  properties: {
    signed_in: {type: 'boolean'},
    auth_method: {type: 'string'},
    refusal_reason: {type: ['string', 'null']},
  },
};

function buildSignInInstruction(hasSecretBindings: boolean): string {
  if (!hasSecretBindings) {
    return `Verify the browser profile is already signed in at ${REC_LOCATIONS_URL}. If a visible "Log in" button appears instead of an authenticated account menu, stop and report signed_in=false with refusal_reason="not_signed_in".`;
  }
  return [
    `Open ${REC_LOCATIONS_URL} (note: https://www.rec.us/ is a marketing page; consumer auth lives on /locations).`,
    'If a cookie consent banner appears, dismiss it. If a visible "Log in" button is present, click it to open the email-first modal.',
    'Type secret binding "rec_email" into input[name="email"] and click "Continue with email".',
    'When input[name="password"] appears, type secret binding "rec_password" and submit. If the account requires Google OAuth or an email magic link with no password field, stop and report signed_in=false with refusal_reason="interactive_sign_in_required".',
  ].join(' ');
}

function buildCheckoutTask(input: CompleteRecCheckoutInput, hasSecretBindings: boolean): string {
  const maxDollars = (input.approvedAmountCents / 100).toFixed(2);
  const signInInstruction = buildSignInInstruction(hasSecretBindings);

  const commitInstruction = input.commit
    ? [
        `Check the remaining hold countdown and the displayed total. If hold_seconds_left is under ${MIN_HOLD_SECONDS} seconds, or if the displayed total exceeds $${maxDollars} (${input.approvedAmountCents} cents), DO NOT click pay; report pay_committed=false and explain in refusal_reason.`,
        'Verify a saved payment method is already selected on the account. Never enter or invent a new card number. If no saved payment method is present, DO NOT click pay; report saved_payment_method_available=false and pay_committed=false.',
        'Otherwise click the visible "Confirm and Pay" button ONCE and wait for the confirmation page to settle. Never click "Confirm and Pay" a second time. Set pay_committed=true once clicked, and booking_confirmed=true only if the page confirms the reservation.',
      ].join(' ')
    : 'REHEARSAL MODE: DO NOT click "Confirm and Pay" or submit payment. Stop once the payment step is visible, report shown_total_cents, hold_seconds_left, saved_payment_method_available, pay_committed=false, booking_confirmed=false, and refusal_reason=null.';

  return [
    `Complete the held Rec.us court checkout for order ${input.orderId}: ${input.venueName} ${input.courtNumber} on ${input.date} ${input.startTime}-${input.endTime} (approved ceiling: $${maxDollars}).`,
    signInInstruction,
    `Navigate to ${REC_CHECKOUT_URL}. Wait for the held cart to render. If you see a CAPTCHA or bot challenge, stop immediately with pay_committed=false and refusal_reason="captcha_encountered".`,
    'If a "Continue to Payment" button is visible, click it and wait for the payment section to load. If an SMS verification prompt blocks progression, stop with pay_committed=false and refusal_reason="sms_verification_required".',
    commitInstruction,
    'Return strictly the JSON schema object.',
  ].join('\n');
}

function parseBool(value: unknown): boolean {
  return value === true;
}

function parseIntOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function parseStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function parseStructuredOutput(summary: Record<string, unknown>): Record<string, unknown> | null {
  if (isRecord(summary.output)) return summary.output;
  if (typeof summary.output === 'string') {
    try {
      const parsed = JSON.parse(summary.output);
      if (isRecord(parsed)) return parsed;
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
    }
  }
  if (typeof summary.result === 'string') {
    try {
      const parsed = JSON.parse(summary.result);
      if (isRecord(parsed)) return parsed;
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
    }
  }
  return null;
}

function parseExtractedSession(value: unknown): RecSessionExtractionResult {
  if (!isRecord(value)) {
    return {ok: false, reason: 'CDP evaluation returned a non-object result.'};
  }
  const pageUrl = typeof value.pageUrl === 'string' ? value.pageUrl : '';
  if (value.ok !== true || !isRecord(value.session)) {
    return {
      ok: false,
      reason: typeof value.reason === 'string' ? value.reason : 'No signed-in Rec.us Firebase session found in browser storage.',
      ...(pageUrl ? {pageUrl} : {}),
    };
  }
  const raw = value.session;
  const idToken = typeof raw.idToken === 'string' ? raw.idToken.trim() : '';
  if (!idToken) {
    return {ok: false, reason: 'Firebase session entry had an empty idToken.', ...(pageUrl ? {pageUrl} : {})};
  }
  const expiresAtMs =
    typeof raw.expiresAtMs === 'number' && Number.isFinite(raw.expiresAtMs) && raw.expiresAtMs > 0
      ? raw.expiresAtMs
      : Date.now() + 3_000_000;
  return {
    ok: true,
    pageUrl,
    session: {
      idToken,
      refreshToken: typeof raw.refreshToken === 'string' ? raw.refreshToken : '',
      localId: typeof raw.localId === 'string' ? raw.localId : '',
      email: typeof raw.email === 'string' ? raw.email : '',
      expiresAtMs,
      ...(typeof raw.firebaseApiKey === 'string' && raw.firebaseApiKey ? {firebaseApiKey: raw.firebaseApiKey} : {}),
    },
  };
}

class RawCdpConnection {
  private nextId = 0;
  private readonly pending = new Map<
    number,
    {resolve: (result: Record<string, unknown>) => void; reject: (err: Error) => void}
  >();

  constructor(private readonly socket: CdpSocketLike) {
    socket.addEventListener('message', (event) => {
      const data = isRecord(event) && typeof event.data === 'string' ? event.data : String(event);
      let msg: unknown;
      try {
        msg = JSON.parse(data);
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        return;
      }
      if (!isRecord(msg) || typeof msg.id !== 'number') return;
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (isRecord(msg.error)) {
        waiter.reject(new BrowserUseError(`CDP error: ${String(msg.error.message ?? 'unknown')}`));
        return;
      }
      waiter.resolve(isRecord(msg.result) ? msg.result : {});
    });

    socket.addEventListener('close', () => {
      for (const [, waiter] of this.pending) {
        waiter.reject(new BrowserUseError('CDP connection closed unexpectedly'));
      }
      this.pending.clear();
    });
  }

  async call(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = DEFAULT_CDP_TIMEOUT_MS): Promise<Record<string, unknown>> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BrowserUseError(`CDP call ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.socket.send(
        JSON.stringify({
          id,
          method,
          params,
          ...(sessionId ? {sessionId} : {}),
        }),
      );
    });
  }

  close(): void {
    this.socket.close();
  }
}

async function openCdpSocket(
  wsUrl: string,
  factory: (url: string) => CdpSocketLike,
  timeoutMs: number,
): Promise<RawCdpConnection> {
  const socket = factory(wsUrl);
  if (socket.readyState === 1) return new RawCdpConnection(socket);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new BrowserUseError(`Timed out connecting to CDP WebSocket after ${timeoutMs}ms`));
    }, timeoutMs);
    const onOpen = () => {
      clearTimeout(timer);
      socket.removeEventListener('error', onError);
      resolve();
    };
    const onError = () => {
      clearTimeout(timer);
      socket.removeEventListener('open', onOpen);
      reject(new BrowserUseError('Failed to connect to Chromium CDP WebSocket'));
    };
    socket.addEventListener('open', onOpen);
    socket.addEventListener('error', onError);
  });
  return new RawCdpConnection(socket);
}

async function resolveCdpTargetWs(
  cdpEndpoint: string,
  fetchFn: typeof fetch,
): Promise<{readonly wsUrl: string; readonly isPageTarget: boolean}> {
  const parsed = new URL(cdpEndpoint);
  if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
    return {wsUrl: parsed.href, isPageTarget: parsed.pathname.includes('/devtools/page/')};
  }
  const base = parsed.href.replace(/\/+$/, '');
  const listRes = await fetchFn(`${base}/json/list`, {headers: {accept: 'application/json'}});
  if (listRes.ok) {
    const targets = (await listRes.json()) as unknown;
    if (Array.isArray(targets)) {
      const pages = targets.filter((t): t is Record<string, unknown> => isRecord(t) && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string');
      const recPage = pages.find((t) => typeof t.url === 'string' && t.url.includes('rec.us'));
      const chosen = recPage ?? pages[0];
      if (chosen && typeof chosen.webSocketDebuggerUrl === 'string') {
        return {wsUrl: chosen.webSocketDebuggerUrl, isPageTarget: true};
      }
    }
  }
  const versionRes = await fetchFn(`${base}/json/version`, {headers: {accept: 'application/json'}});
  if (!versionRes.ok) {
    throw new BrowserUseError(`CDP discovery endpoint returned HTTP ${versionRes.status}`, versionRes.status);
  }
  const version = (await versionRes.json()) as unknown;
  const wsUrl = isRecord(version) && typeof version.webSocketDebuggerUrl === 'string' ? version.webSocketDebuggerUrl : '';
  if (!wsUrl) {
    throw new BrowserUseError('CDP /json/version omitted webSocketDebuggerUrl');
  }
  return {wsUrl, isPageTarget: false};
}

/**
 * Extracts a signed-in Rec.us Firebase `RecSession` from a running Chromium instance (local `--remote-debugging-port`
 * or Browser Use Cloud `cdpUrl`) by reading `firebaseLocalStorageDb` over Chrome DevTools Protocol.
 */
export async function extractRecSessionFromCdp(
  cdpEndpoint: string,
  opts: ExtractCdpSessionOptions = {},
): Promise<RecSessionExtractionResult> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CDP_TIMEOUT_MS;
  const wsFactory = opts.webSocketFactory ?? ((url: string) => new WebSocket(url) as unknown as CdpSocketLike);

  const {wsUrl, isPageTarget} = await resolveCdpTargetWs(cdpEndpoint, fetchFn);
  const cdp = await openCdpSocket(wsUrl, wsFactory, timeoutMs);
  try {
    let sessionId: string | undefined;
    if (!isPageTarget) {
      const targetsRes = await cdp.call('Target.getTargets', {}, undefined, timeoutMs);
      const infos = Array.isArray(targetsRes.targetInfos) ? targetsRes.targetInfos.filter(isRecord) : [];
      const pages = infos.filter((t) => t.type === 'page' && typeof t.targetId === 'string');
      const recTarget = pages.find((t) => typeof t.url === 'string' && t.url.includes('rec.us'));
      let targetId = recTarget ? String(recTarget.targetId) : pages[0] ? String(pages[0].targetId) : '';
      if (!targetId) {
        const created = await cdp.call('Target.createTarget', {url: REC_LOCATIONS_URL}, undefined, timeoutMs);
        targetId = typeof created.targetId === 'string' ? created.targetId : '';
      }
      if (!targetId) {
        return {ok: false, reason: 'No page target available in Chromium CDP session.'};
      }
      const attached = await cdp.call('Target.attachToTarget', {targetId, flatten: true}, undefined, timeoutMs);
      sessionId = typeof attached.sessionId === 'string' ? attached.sessionId : undefined;
    }

    const hrefRes = await cdp.call(
      'Runtime.evaluate',
      {expression: 'location.href', returnByValue: true},
      sessionId,
      timeoutMs,
    );
    const currentHref =
      isRecord(hrefRes.result) && typeof hrefRes.result.value === 'string' ? hrefRes.result.value : '';
    if (opts.navigateIfNeeded !== false && !currentHref.includes('rec.us')) {
      await cdp.call('Page.enable', {}, sessionId, timeoutMs);
      await cdp.call('Page.navigate', {url: REC_LOCATIONS_URL}, sessionId, timeoutMs);
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }

    const evalRes = await cdp.call(
      'Runtime.evaluate',
      {
        expression: FIREBASE_SESSION_READ_EXPRESSION,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId,
      timeoutMs,
    );
    const val = isRecord(evalRes.result) ? evalRes.result.value : null;
    return parseExtractedSession(val);
  } finally {
    cdp.close();
  }
}

/** Browser Use Cloud v4 client for hosted browser sessions, Rec.us session acquisition, and structured checkout runs. */
export class BrowserUseClient {
  private readonly apiKey: string;
  private readonly apiBase: string;
  private readonly defaultProfileId?: string;
  private readonly defaultModel?: string;
  private readonly defaultMaxCostUsd: number;
  private readonly pollIntervalMs: number;
  private readonly runTimeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly webSocketFactory?: (url: string) => CdpSocketLike;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(opts: BrowserUseClientOptions) {
    this.apiKey = opts.apiKey;
    this.apiBase = String(opts.apiBase ?? DEFAULT_BROWSER_USE_API_BASE).replace(/\/+$/, '');
    this.defaultProfileId = opts.profileId;
    this.defaultModel = opts.model;
    this.defaultMaxCostUsd = opts.maxCostUsd ?? 1;
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.runTimeoutMs = opts.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
    this.fetchFn = opts.fetchImpl ?? fetch;
    this.webSocketFactory = opts.webSocketFactory;
    this.sleepFn = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** Configured default Browser Use profile UUID, if any. */
  get profileId(): string | undefined {
    return this.defaultProfileId;
  }

  private async request(method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
    const url = `${this.apiBase}/${path.replace(/^\/+/, '')}`;
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method,
        headers: {
          'x-browser-use-api-key': this.apiKey,
          accept: 'application/json',
          ...(body !== undefined ? {'content-type': 'application/json'} : {}),
        },
        ...(body !== undefined ? {body: JSON.stringify(body)} : {}),
      });
    } catch (cause) {
      throw new BrowserUseError(`Browser Use transport error on ${method} ${path}`, 0, cause);
    }

    const text = await res.text();
    let parsed: unknown = {};
    if (text.trim().length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch (cause) {
        if (!res.ok) {
          throw new BrowserUseError(`Browser Use ${method} ${path} failed with HTTP ${res.status}`, res.status, cause);
        }
        throw new BrowserUseError(`Browser Use ${method} ${path} returned non-JSON`, res.status, cause);
      }
    }

    if (!res.ok) {
      const detail =
        isRecord(parsed) && typeof parsed.detail === 'string'
          ? parsed.detail
          : isRecord(parsed) && typeof parsed.message === 'string'
            ? parsed.message
            : `HTTP ${res.status}`;
      throw new BrowserUseError(`Browser Use ${method} ${path} rejected: ${detail}`, res.status);
    }
    if (!isRecord(parsed)) {
      throw new BrowserUseError(`Browser Use ${method} ${path} returned non-object response`, res.status);
    }
    return parsed;
  }

  /** Creates a hosted US Chromium browser session with CAPTCHA solving disabled (`POST /browsers`). */
  async createBrowser(opts: CreateBrowserOptions = {}): Promise<HostedBrowserSession> {
    const profileId = opts.profileId ?? this.defaultProfileId;
    const payload: Record<string, unknown> = {
      proxyCountryCode: 'us',
      timeout: opts.timeoutMinutes ?? 15,
      solveCaptchas: false,
      enableRecording: false,
      ...(profileId ? {profileId} : {}),
      ...(opts.metadata ? {metadata: opts.metadata} : {}),
    };
    const data = await this.request('POST', '/browsers', payload);
    const id = typeof data.id === 'string' ? data.id : '';
    const cdpUrl = typeof data.cdpUrl === 'string' ? data.cdpUrl : '';
    if (!id || !cdpUrl) {
      if (id) {
        await this.stopBrowser(id);
      }
      throw new BrowserUseError('Browser Use createBrowser response omitted id or cdpUrl');
    }
    return {
      id,
      status: typeof data.status === 'string' ? data.status : 'running',
      cdpUrl,
      liveUrl: typeof data.liveUrl === 'string' ? data.liveUrl : null,
      timeoutAt: typeof data.timeoutAt === 'string' ? data.timeoutAt : '',
    };
  }

  /** Stops a hosted browser session (`PATCH /browsers/{sessionId}`). */
  async stopBrowser(sessionId: string): Promise<boolean> {
    try {
      await this.request('PATCH', `/browsers/${encodeURIComponent(sessionId)}`, {action: 'stop'});
      return true;
    } catch (err) {
      if (err instanceof BrowserUseError) return false;
      throw err;
    }
  }

  /** Polls lightweight run status (`GET /runs/{runId}/status`). */
  async getRunStatus(runId: string): Promise<BrowserUseRunStatus> {
    const data = await this.request('GET', `/runs/${encodeURIComponent(runId)}/status`);
    return String(data.status ?? 'failed') as BrowserUseRunStatus;
  }

  /** Fetches the completed run summary (`GET /runs/{runId}`). */
  async getRun(runId: string): Promise<Record<string, unknown>> {
    return this.request('GET', `/runs/${encodeURIComponent(runId)}`);
  }

  /** Cancels an active Browser Use run (`POST /runs/{runId}/cancel`). */
  async cancelRun(runId: string): Promise<void> {
    await this.request('POST', `/runs/${encodeURIComponent(runId)}/cancel`);
  }

  private async runToCompletion(payload: Record<string, unknown>): Promise<{
    readonly runId: string;
    readonly status: BrowserUseRunStatus;
    readonly summary: Record<string, unknown>;
  }> {
    const created = await this.request('POST', '/runs', payload);
    const runId = typeof created.id === 'string' ? created.id : '';
    if (!runId) {
      throw new BrowserUseError('Browser Use POST /runs response omitted run id');
    }

    const deadline = Date.now() + this.runTimeoutMs;
    let status = String(created.status ?? 'queued') as BrowserUseRunStatus;
    while (!TERMINAL_RUN_STATUSES.has(status)) {
      if (Date.now() >= deadline) {
        try {
          await this.cancelRun(runId);
        } catch (cancelErr) {
          if (!(cancelErr instanceof BrowserUseError)) throw cancelErr;
        }
        throw new BrowserUseError(`Browser Use run ${runId} timed out after ${this.runTimeoutMs}ms`);
      }
      await this.sleepFn(this.pollIntervalMs);
      status = await this.getRunStatus(runId);
    }

    const summary = await this.getRun(runId);
    return {runId, status, summary};
  }

  /**
   * Acquires a live Rec.us Firebase `RecSession` from a persistent Browser Use profile (via CDP extraction of
   * `firebaseLocalStorageDb`), optionally running the `https://www.rec.us/locations` email-first sign-in flow first
   * when credentials are provided.
   */
  async acquireRecSession(opts: {
    readonly profileId?: string;
    readonly email?: string;
    readonly password?: string;
    readonly signInIfNeeded?: boolean;
  } = {}): Promise<RecSessionExtractionResult> {
    const profileId = opts.profileId ?? this.defaultProfileId;
    const browser = await this.createBrowser({
      profileId,
      timeoutMinutes: 10,
      metadata: {purpose: 'rec_session_extract'},
    });
    try {
      const initial = await extractRecSessionFromCdp(browser.cdpUrl, {
        fetchImpl: this.fetchFn,
        webSocketFactory: this.webSocketFactory,
        navigateIfNeeded: true,
      });
      if (initial.ok) return initial;

      if (opts.signInIfNeeded !== false && opts.email && opts.password) {
        const model = this.defaultModel;
        const {summary} = await this.runToCompletion({
          task: [
            buildSignInInstruction(true),
            'Stop as soon as sign-in completes and the authenticated Rec.us page loads. Return strictly the JSON schema object.',
          ].join('\n'),
          outputSchema: SIGN_IN_OUTPUT_SCHEMA,
          maxCostUsd: this.defaultMaxCostUsd,
          browserSettings: {
            solveCaptchas: false,
            proxyCountryCode: 'us',
            ...(profileId ? {profileId} : {}),
          },
          secretBindings: [
            {alias: 'rec_email', source: {type: 'inline', value: opts.email}, allowedDomains: ['rec.us']},
            {alias: 'rec_password', source: {type: 'inline', value: opts.password}, allowedDomains: ['rec.us']},
          ],
          metadata: {purpose: 'rec_sign_in'},
          ...(model ? {model} : {}),
        });
        const parsed = parseStructuredOutput(summary);
        if (!parsed || parsed.signed_in !== true) {
          return {
            ok: false,
            reason: parseStringOrNull(parsed?.refusal_reason) ?? 'Browser Use sign-in run did not complete.',
          };
        }
        const retryBrowser = await this.createBrowser({
          profileId,
          timeoutMinutes: 5,
          metadata: {purpose: 'rec_session_extract_post_signin'},
        });
        try {
          return await extractRecSessionFromCdp(retryBrowser.cdpUrl, {
            fetchImpl: this.fetchFn,
            webSocketFactory: this.webSocketFactory,
            navigateIfNeeded: true,
          });
        } finally {
          await this.stopBrowser(retryBrowser.id);
        }
      }

      return initial;
    } finally {
      await this.stopBrowser(browser.id);
    }
  }

  /**
   * Opens a hosted Browser Use browser with `liveUrl` so a human can sign into `www.rec.us` and add a card on file
   * directly inside Rec.us's Stripe Elements UI (`/app/profile/payment-methods`). Caller must stop the browser when finished.
   */
  async openInteractiveSetupSession(opts: {
    readonly profileId?: string;
    readonly targetUrl?: string;
    readonly timeoutMinutes?: number;
  } = {}): Promise<InteractiveSetupSession> {
    const targetUrl = opts.targetUrl ?? REC_PAYMENT_METHODS_URL;
    const browser = await this.createBrowser({
      profileId: opts.profileId,
      timeoutMinutes: opts.timeoutMinutes ?? 15,
      metadata: {purpose: 'rec_interactive_setup'},
    });
    return {
      browserId: browser.id,
      liveUrl: browser.liveUrl,
      targetUrl,
      timeoutAt: browser.timeoutAt,
    };
  }

  /**
   * Drives `https://www.rec.us/cart/checkout` via Browser Use v4 `/runs` to rehearse or finalize a held order using
   * the operator's saved payment method on Rec.us. Never handles raw card numbers and always disables CAPTCHA solving.
   */
  async completeRecCheckout(input: CompleteRecCheckoutInput): Promise<RecCheckoutRunOutcome> {
    const profileId = input.profileId ?? this.defaultProfileId;
    const secretBindings: Record<string, unknown>[] = [];
    if (input.email && input.password) {
      secretBindings.push(
        {
          alias: 'rec_email',
          source: {type: 'inline', value: input.email},
          allowedDomains: ['rec.us'],
        },
        {
          alias: 'rec_password',
          source: {type: 'inline', value: input.password},
          allowedDomains: ['rec.us'],
        },
      );
    }

    const model = input.model ?? this.defaultModel;
    const payload: Record<string, unknown> = {
      task: buildCheckoutTask(input, secretBindings.length > 0),
      outputSchema: CHECKOUT_OUTPUT_SCHEMA,
      maxCostUsd: input.maxCostUsd ?? this.defaultMaxCostUsd,
      browserSettings: {
        solveCaptchas: false,
        proxyCountryCode: 'us',
        ...(profileId ? {profileId} : {}),
      },
      metadata: {
        order_id: input.orderId,
        mode: input.commit ? 'commit' : 'rehearsal',
      },
      ...(model ? {model} : {}),
      ...(secretBindings.length > 0 ? {secretBindings} : {}),
    };

    const {runId, status, summary} = await this.runToCompletion(payload);
    const parsed = parseStructuredOutput(summary);
    const runError = parseStringOrNull(summary.error);
    if (!parsed) {
      return {
        runId,
        status,
        signedIn: false,
        reachedPaymentStep: false,
        shownTotalCents: null,
        holdSecondsLeft: null,
        savedPaymentMethodAvailable: false,
        payCommitted: input.commit && status === 'completed',
        bookingConfirmed: false,
        rehearsed: !input.commit && status === 'completed',
        refusalReason: runError ?? `Browser Use run ended with status "${status}" and no structured output.`,
      };
    }

    const payCommitted = parseBool(parsed.pay_committed);
    const reachedPaymentStep = parseBool(parsed.reached_payment_step);
    return {
      runId,
      status,
      signedIn: parseBool(parsed.signed_in),
      reachedPaymentStep,
      shownTotalCents: parseIntOrNull(parsed.shown_total_cents),
      holdSecondsLeft: parseIntOrNull(parsed.hold_seconds_left),
      savedPaymentMethodAvailable: parseBool(parsed.saved_payment_method_available),
      payCommitted,
      bookingConfirmed: parseBool(parsed.booking_confirmed),
      rehearsed: !input.commit && reachedPaymentStep && !payCommitted,
      refusalReason: parseStringOrNull(parsed.refusal_reason) ?? runError,
    };
  }
}
