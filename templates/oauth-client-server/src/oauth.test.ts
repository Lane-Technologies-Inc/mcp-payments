import {createHash} from 'node:crypto';
import {readdirSync, readFileSync} from 'node:fs';
import {create, type DescService} from '@bufbuild/protobuf';
import {timestampFromMs} from '@bufbuild/protobuf/wkt';
import {createConnectRouter, type ServiceImpl} from '@connectrpc/connect';
import {createFetchHandler} from '@connectrpc/connect/protocol';
import {RefusalCode, type LineItem as ProtoLineItem} from '@getonlane/mcp-payments-proto/common/v1';
import {
  BillingService,
  CartSchema,
  CartService,
  CheckoutService,
  CheckoutSessionStatus,
  CheckoutState,
  CloseStatus,
  PaymentAuthorizedSchema,
  PaymentRequiredSchema,
  SavePaymentMethodMode,
  type CartEntry as ProtoCartEntry,
} from '@getonlane/mcp-payments-proto/processor/v1';
import {
  LANE_PROCESSOR,
  generateLaneKeyPair,
  type LaneKeyPair,
} from '@getonlane/mcp-payments';
import {exportJWK, generateKeyPair, SignJWT} from 'jose';
import {describe, expect, it} from 'vitest';
import {createOAuthPaidServer} from './app.js';
import {readOAuthClientConfig, readOAuthServerConfig} from './config.js';
import {OAuthMcpClient} from './oauth-client.js';
import {createDevOAuthServer} from './oauth-dev-server.js';
import {
  canonicalResourceUri,
  formatWwwAuthenticateBearer,
  generatePkcePair,
  parseWwwAuthenticateBearer,
  protectedResourceMetadataPath,
  verifyPkceS256,
} from './oauth-types.js';
import {createOAuthTokenVerifier, OAuthVerificationError} from './oauth-verifier.js';

const RESOURCE = new URL('https://oauth-shop.example/mcp');
const PROCESSOR_CLIENT = 'https://pay.getonlane.com/.well-known/lane-processor.json';

function sha256Hex(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

async function signCompactJwt(
  keyPair: LaneKeyPair,
  typ: string,
  claims: Record<string, unknown>,
): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({alg: keyPair.alg ?? 'ES256', kid: keyPair.kid, typ})
    .sign(keyPair.privateKey);
}

type MockSession = {
  ownerSub: string;
  lines: ProtoCartEntry[];
  frozenFor?: string;
};

type MockCheckout = {
  checkoutId: string;
  cartId: string;
  ownerSub: string;
  clientResource?: string;
  lineItems: ProtoLineItem[];
  maximumTotalCents: bigint;
  approved: boolean;
  closed: boolean;
  cartMandateJws: string;
  paymentMandateJws: string;
  paymentReceiptJws: string;
};

function centsOf(line: ProtoLineItem): bigint {
  const qty = BigInt(line.quantity || 1);
  const t = line.price?.type;
  if (!t) return 0n;
  if (t.case === 'fixed') return t.value.amountCents * qty;
  if (t.case === 'variable') return t.value.quoteCents ?? 0n;
  return 0n;
}

async function createMockLaneProcessor(merchantKey: LaneKeyPair) {
  const processorKey = await generateLaneKeyPair({kid: 'proc-oauth-1'});
  const checkouts = new Map<string, MockCheckout>();
  const sessions = new Map<string, MockSession>();
  const charges: Array<{checkoutId: string; amountCents: bigint; idempotencyKey: string}> = [];
  let seq = 0;

  const sessionKey = (sub: string, cartId: string) => `${sub}::${cartId}`;
  const getSession = (sub: string, cartId: string): MockSession => {
    const key = sessionKey(sub, cartId);
    let session = sessions.get(key);
    if (!session) {
      session = {ownerSub: sub, lines: []};
      sessions.set(key, session);
    }
    return session;
  };

  const toProtoCart = (cartId: string, session: MockSession) =>
    create(CartSchema, {
      cartId,
      currency: 'USD',
      lineItems: session.lines,
      ...(session.frozenFor ? {checkoutId: session.frozenFor} : {}),
    });

  const router = createConnectRouter();
  const mount = <S extends DescService>(service: S, impl: Partial<ServiceImpl<S>>) => {
    const full = Object.fromEntries(
      service.methods.map((m) => [
        m.localName,
        (impl as Record<string, unknown>)[m.localName] ?? (async () => create(m.output)),
      ]),
    );
    router.service(service, full as unknown as Partial<ServiceImpl<S>>);
  };

  mount(CartService, {
    getCart: async (req) => {
      const ownerSub = req.caller?.sub ?? '';
      const session = getSession(ownerSub, req.cartId);
      return {outcome: {case: 'cart', value: toProtoCart(req.cartId, session)}};
    },
  });

  mount(CheckoutService, {
    openCheckout: async (req) => {
      const ownerSub = req.caller?.sub ?? '';
      const session = getSession(ownerSub, req.cartId);
      if (session.frozenFor) {
        const existing = checkouts.get(session.frozenFor);
        if (existing && existing.ownerSub === ownerSub) {
          if (existing.approved) {
            const nowTs = timestampFromMs(Date.now());
            return {
              outcome: {
                case: 'authorized',
                value: create(PaymentAuthorizedSchema, {
                  checkout: {
                    checkoutId: existing.checkoutId,
                    cartId: existing.cartId,
                    version: 2,
                    state: existing.closed ? CheckoutState.CLOSED : CheckoutState.AUTHORIZED,
                    updatedAt: nowTs,
                    cartMandateJws: existing.cartMandateJws,
                    approval: {url: `https://checkout.getonlane.com/ap2?checkout_id=${existing.checkoutId}`},
                    authorization: {
                      paymentMandateId: `pm_${existing.checkoutId}`,
                      paymentId: `pay_${existing.checkoutId}`,
                      processorClientId: PROCESSOR_CLIENT,
                      authorizedAt: nowTs,
                    },
                  },
                  session: {
                    checkoutId: existing.checkoutId,
                    status: CheckoutSessionStatus.AUTHORIZED,
                    amountCents: existing.maximumTotalCents,
                    currency: 'USD',
                    chargeCount: 0,
                    approvalUrl: `https://checkout.getonlane.com/ap2?checkout_id=${existing.checkoutId}`,
                    paymentMandateJws: existing.paymentMandateJws,
                    paymentReceiptJws: existing.paymentReceiptJws,
                    subscriptions: [],
                  },
                  lineItems: existing.lineItems,
                }),
              },
            };
          }
          return {
            outcome: {
              case: 'paymentRequired',
              value: create(PaymentRequiredSchema, {
                checkoutId: existing.checkoutId,
                currency: 'USD',
                maximumTotalCents: existing.maximumTotalCents,
                lineItems: existing.lineItems,
                supportedPaymentMethods: [
                  {
                    method: {
                      case: 'hostedCard',
                      value: {
                        name: 'Card',
                        description: 'Pay with card',
                        approvalUrl: `https://checkout.getonlane.com/ap2?checkout_id=${existing.checkoutId}`,
                        saveCardOption: SavePaymentMethodMode.OPTIONAL,
                      },
                    },
                  },
                ],
                nextStep: 'Approve payment and retry.',
              }),
            },
          };
        }
      }

      const lineItems: ProtoLineItem[] = req.lineItems.map((l) => {
        const def = l.itemRef.case === 'item' ? l.itemRef.value : undefined;
        const id = def?.id ?? (l.itemRef.case === 'lineItemId' ? l.itemRef.value : 'item');
        return {
          $typeName: 'mcp_payments.common.v1.LineItem',
          id,
          version: def?.version ?? 1,
          title: def?.title ?? id,
          description: def?.description,
          quantity: l.quantity ?? 1,
          price: l.price,
        };
      });
      const maxTotal = lineItems.reduce((sum, l) => sum + centsOf(l), 0n);
      const checkoutId = `chk_oauth_${++seq}`;
      const nowSec = Math.floor(Date.now() / 1000);
      const cartHash = sha256Hex(`${checkoutId}:${req.cartId}:${ownerSub}`);
      const cartMandateJws = await signCompactJwt(merchantKey, 'ap2+cart+jwt', {
        vct: 'mandate.cart.1',
        iss: RESOURCE.href,
        sub: ownerSub,
        aud: PROCESSOR_CLIENT,
        jti: `cm_${checkoutId}`,
        iat: nowSec,
        exp: nowSec + 900,
        checkout_id: checkoutId,
        cart_hash: cartHash,
        environment: 'sandbox',
        currency: 'USD',
        maximum_total_cents: Number(maxTotal),
        line_items: lineItems.map((l) => ({
          id: l.id,
          version: l.version,
          title: l.title,
          quantity: l.quantity,
          price:
            l.price?.type.case === 'variable'
              ? {
                  type: 'variable',
                  billing_terms: l.price.type.value.billingTerms || 'metered usage',
                  quote_cents: Number(l.price.type.value.quoteCents ?? 0n),
                }
              : {type: 'fixed', amount_cents: Number(centsOf(l))},
        })),
        tool_call: {tool_name: req.tool ?? '', args_hash: req.argsHash ?? ''},
        accepted_processors: [PROCESSOR_CLIENT],
      });
      const paymentMandateJws = await signCompactJwt(processorKey, 'mandate+sd-jwt', {
        vct: 'mandate.payment.open.1',
        iss: 'https://id.getonlane.com',
        sub: ownerSub,
        aud: PROCESSOR_CLIENT,
        jti: `pm_${checkoutId}`,
        iat: nowSec,
        exp: nowSec + 3600,
        checkout_id: checkoutId,
        environment: 'sandbox',
        constraints: {
          'payment.budget': {max: Number(maxTotal), currency: 'USD'},
          'payment.cart_hash': cartHash,
        },
      });
      const paymentReceiptJws = await signCompactJwt(processorKey, 'ap2+receipt+jwt', {
        vct: 'mandate.receipt.1',
        iss: PROCESSOR_CLIENT,
        sub: ownerSub,
        aud: RESOURCE.href,
        jti: `pr_${checkoutId}`,
        iat: nowSec,
        payment_id: `pay_${checkoutId}`,
        payment_mandate_id: `pm_${checkoutId}`,
        amount: {value: Number(maxTotal), currency: 'USD'},
        payment_status: {state: 'authorized'},
        payment_method_details: {
          rail: 'card',
          environment: 'sandbox',
          cart_hash: cartHash,
          checkout_id: checkoutId,
        },
      });
      const record: MockCheckout = {
        checkoutId,
        cartId: req.cartId,
        ownerSub,
        ...(req.caller?.clientResource ? {clientResource: req.caller.clientResource} : {}),
        lineItems,
        maximumTotalCents: maxTotal,
        approved: false,
        closed: false,
        cartMandateJws,
        paymentMandateJws,
        paymentReceiptJws,
      };
      checkouts.set(checkoutId, record);
      session.frozenFor = checkoutId;

      return {
        outcome: {
          case: 'paymentRequired',
          value: create(PaymentRequiredSchema, {
            checkoutId,
            currency: 'USD',
            maximumTotalCents: maxTotal,
            lineItems,
            supportedPaymentMethods: [
              {
                method: {
                  case: 'hostedCard',
                  value: {
                    name: 'Card',
                    description: 'Pay with card',
                    approvalUrl: `https://checkout.getonlane.com/ap2?checkout_id=${checkoutId}`,
                    saveCardOption: SavePaymentMethodMode.OPTIONAL,
                  },
                },
              },
            ],
            nextStep: 'Approve payment and retry.',
          }),
        },
      };
    },
    getCheckout: async (req) => {
      const record = checkouts.get(req.checkoutId);
      if (!record) return {outcome: {case: 'read', value: {}}};
      return {
        outcome: {
          case: 'read',
          value: {
            checkout: {
              checkoutId: record.checkoutId,
              cartId: record.cartId,
              version: 2,
              state: record.closed
                ? CheckoutState.CLOSED
                : record.approved
                  ? CheckoutState.AUTHORIZED
                  : CheckoutState.AWAITING_APPROVAL,
              updatedAt: timestampFromMs(Date.now()),
              cartMandateJws: record.cartMandateJws,
            },
          },
        },
      };
    },
    closeCheckout: async (req) => {
      const record = checkouts.get(req.checkoutId);
      if (!record) {
        return {outcome: {case: 'refusal', value: {code: RefusalCode.INVALID_REQUEST, message: 'unknown checkout'}}};
      }
      record.closed = true;
      const nowSec = Math.floor(Date.now() / 1000);
      const confirmationJws = await signCompactJwt(merchantKey, 'ap2+order+jwt', {
        vct: 'mandate.order.1',
        iss: RESOURCE.href,
        sub: record.ownerSub,
        aud: PROCESSOR_CLIENT,
        jti: `ord_${record.checkoutId}`,
        iat: nowSec,
        exp: nowSec + 900,
        order_id: req.orderId,
        checkout_id: record.checkoutId,
        cart_hash: sha256Hex(`${record.checkoutId}:${record.cartId}:${record.ownerSub}`),
        payment_mandate_id: `pm_${record.checkoutId}`,
        ...(req.proofHash ? {proof_hash: req.proofHash} : {}),
      });
      return {
        outcome: {
          case: 'closed',
          value: {
            checkout: {
              checkoutId: record.checkoutId,
              cartId: record.cartId,
              version: 3,
              state: CheckoutState.CLOSED,
              updatedAt: timestampFromMs(Date.now()),
              cartMandateJws: record.cartMandateJws,
              order: {orderId: req.orderId, confirmationJws},
            },
            status: req.proofHash ? CloseStatus.DELIVERED : CloseStatus.CLOSED,
            orderId: req.orderId,
            checkoutId: record.checkoutId,
            cartHash: sha256Hex(`${record.checkoutId}:${record.cartId}:${record.ownerSub}`),
            paymentMandateId: `pm_${record.checkoutId}`,
            paymentId: `pay_${record.checkoutId}`,
            confirmedAt: timestampFromMs(Date.now()),
            ...(req.proofHash ? {proofHash: req.proofHash} : {}),
          },
        },
      };
    },
    cancelCheckout: async (req) => {
      const record = checkouts.get(req.checkoutId);
      if (!record) {
        return {outcome: {case: 'refusal', value: {code: RefusalCode.INVALID_REQUEST, message: 'unknown checkout'}}};
      }
      record.closed = true;
      return {
        outcome: {
          case: 'cancelled',
          value: {
            checkoutId: record.checkoutId,
            paymentId: `pay_${record.checkoutId}`,
            reason: req.reason,
            checkout: {
              checkoutId: record.checkoutId,
              cartId: record.cartId,
              version: 3,
              state: CheckoutState.CANCELLED,
              updatedAt: timestampFromMs(Date.now()),
              cartMandateJws: record.cartMandateJws,
            },
          },
        },
      };
    },
  });

  mount(BillingService, {
    emitCharge: async (req) => {
      const record = checkouts.get(req.checkoutId);
      if (!record) {
        return {outcome: {case: 'refusal', value: {code: RefusalCode.INVALID_REQUEST, message: 'unknown checkout'}}};
      }
      const amountCents = req.amountCents ?? record.maximumTotalCents;
      const nowSec = Math.floor(Date.now() / 1000);
      const idempotencyKey = req.idempotencyKey ?? `step_${charges.length + 1}`;
      charges.push({checkoutId: req.checkoutId, amountCents, idempotencyKey});
      const receiptJws = await signCompactJwt(merchantKey, 'ap2+charge+jwt', {
        vct: 'mandate.charge.1',
        iss: RESOURCE.href,
        jti: `rcp_${idempotencyKey}`,
        iat: nowSec,
        checkout_id: record.checkoutId,
        payment_mandate_id: `pm_${record.checkoutId}`,
        idempotency_key: idempotencyKey,
        amount_cents: Number(amountCents),
      });
      return {
        outcome: {
          case: 'recorded',
          value: {
            duplicate: false,
            chargeReceipt: {
              jws: receiptJws,
              receiptId: `rcp_${idempotencyKey}`,
              checkoutId: record.checkoutId,
              paymentMandateId: `pm_${record.checkoutId}`,
              idempotencyKey,
              amountCents,
              issuedAt: timestampFromMs(Date.now()),
            },
          },
        },
      };
    },
  });

  const apiOrigin = new URL(LANE_PROCESSOR.baseUrl).origin;
  const handlers = new Map(router.handlers.map((h) => [h.requestPath, createFetchHandler(h)]));
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const handler = url.origin === apiOrigin ? handlers.get(url.pathname) : undefined;
    if (handler) return handler(req);
    throw new Error(`Unexpected external fetch in unit test: ${req.url}`);
  }) as typeof fetch;

  return {
    fetchImpl,
    checkouts,
    charges,
    approve(checkoutId: string) {
      const record = checkouts.get(checkoutId);
      if (!record) throw new Error(`Unknown checkout ${checkoutId}`);
      record.approved = true;
    },
  };
}

function makeRedirectFollowAuthorizer(serverFetch: (req: Request) => Promise<Response>) {
  return async ({authorizationUrl}: {readonly authorizationUrl: URL}) => {
    const res = await serverFetch(new Request(authorizationUrl.href, {method: 'GET', redirect: 'manual'}));
    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toBeTruthy();
    const callbackUrl = new URL(location!);
    return {
      code: callbackUrl.searchParams.get('code') ?? '',
      state: callbackUrl.searchParams.get('state') ?? undefined,
    };
  };
}

describe('oauth-client-server template', () => {
  it('validates PKCE S256, RFC 9728 metadata paths, and WWW-Authenticate challenge headers', () => {
    const pkce = generatePkcePair();
    expect(verifyPkceS256(pkce.codeVerifier, pkce.codeChallenge)).toBe(true);
    expect(verifyPkceS256('wrong-verifier', pkce.codeChallenge)).toBe(false);

    expect(canonicalResourceUri('https://shop.example/mcp/#frag')).toBe('https://shop.example/mcp');
    expect(protectedResourceMetadataPath(new URL('https://shop.example/mcp'))).toBe(
      '/.well-known/oauth-protected-resource/mcp',
    );
    expect(protectedResourceMetadataPath(new URL('https://shop.example/'))).toBe(
      '/.well-known/oauth-protected-resource',
    );

    const header = formatWwwAuthenticateBearer({
      realm: 'mcp',
      resourceMetadata: 'https://shop.example/.well-known/oauth-protected-resource/mcp',
      scope: 'mcp:tools mcp:payments',
      error: 'invalid_token',
      errorDescription: 'Token expired',
    });
    const parsed = parseWwwAuthenticateBearer(header);
    expect(parsed).toEqual({
      realm: 'mcp',
      resourceMetadata: 'https://shop.example/.well-known/oauth-protected-resource/mcp',
      scope: 'mcp:tools mcp:payments',
      error: 'invalid_token',
      errorDescription: 'Token expired',
    });
  });

  it('validates server and client startup config fail-closed', () => {
    expect(() => readOAuthServerConfig({})).toThrow(/LANE_CLIENT_ID/);
    expect(() =>
      readOAuthServerConfig({
        LANE_CLIENT_ID: 'lane_cid_test_1',
        LANE_CLIENT_SECRET: 'lane_cs_test_1',
        RESOURCE: 'https://prod.example/mcp',
      }),
    ).toThrow(/OAUTH_ISSUER/);

    const local = readOAuthServerConfig({
      LANE_CLIENT_ID: 'lane_cid_test_1',
      LANE_CLIENT_SECRET: 'lane_cs_test_1',
    });
    expect(local.devAuthServer).toBe(true);
    expect(local.resource.href).toBe('http://127.0.0.1:3001/mcp');

    const prod = readOAuthServerConfig({
      LANE_CLIENT_ID: 'lane_cid_test_1',
      LANE_CLIENT_SECRET: 'lane_cs_test_1',
      RESOURCE: 'https://mcp.example/mcp',
      OAUTH_ISSUER: 'https://auth.example',
    });
    expect(prod.devAuthServer).toBe(false);
    expect(prod.oauthJwksUri?.href).toBe('https://auth.example/.well-known/jwks.json');

    expect(() => readOAuthClientConfig({OAUTH_GRANT_TYPE: 'client_credentials'})).toThrow(/OAUTH_CLIENT_ID/);
    const m2m = readOAuthClientConfig({
      MCP_URL: 'https://mcp.example/mcp',
      OAUTH_CLIENT_ID: 'm2m_1',
      OAUTH_CLIENT_SECRET: 'secret_1',
    });
    expect(m2m.grantType).toBe('client_credentials');
  });

  it('challenges unauthenticated /mcp requests with RFC 9728 WWW-Authenticate and serves metadata', async () => {
    const merchantKey = await generateLaneKeyPair({kid: 'oauth-srv-1'});
    const mockLane = await createMockLaneProcessor(merchantKey);
    const app = await createOAuthPaidServer({
      resource: RESOURCE,
      clientId: 'lane_cid_test_1',
      clientSecret: 'lane_cs_test_1',
      signingKeys: merchantKey,
      fetchImpl: mockLane.fetchImpl,
    });

    const unauth = await app.fetch(
      new Request(RESOURCE.href, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {}}),
      }),
    );
    expect(unauth.status).toBe(401);
    const challenge = parseWwwAuthenticateBearer(unauth.headers.get('www-authenticate'));
    expect(challenge?.resourceMetadata).toBe('https://oauth-shop.example/.well-known/oauth-protected-resource/mcp');

    const prmRes = await app.fetch(new Request(challenge!.resourceMetadata!));
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as {resource: string; authorization_servers: string[]};
    expect(prm.resource).toBe('https://oauth-shop.example/mcp');
    expect(prm.authorization_servers).toEqual(['https://oauth-shop.example']);
  });

  it('completes OAuth 2.1 DCR + PKCE S256 end-to-end with @getonlane/mcp-payments fixed and metered tools', async () => {
    const merchantKey = await generateLaneKeyPair({kid: 'oauth-srv-2'});
    const mockLane = await createMockLaneProcessor(merchantKey);
    const app = await createOAuthPaidServer({
      resource: RESOURCE,
      clientId: 'lane_cid_test_1',
      clientSecret: 'lane_cs_test_1',
      signingKeys: merchantKey,
      fetchImpl: mockLane.fetchImpl,
      devAuthServer: {defaultSubject: 'usr_alice_oauth'},
    });

    const appFetch: typeof fetch = (input, init) => app.fetch(new Request(input, init));
    const oauthClient = new OAuthMcpClient({
      mcpUrl: RESOURCE,
      clientName: 'test-pkce-agent',
      scopes: ['mcp:tools', 'mcp:payments'],
      fetchImpl: appFetch,
      authorize: makeRedirectFollowAuthorizer((req) => app.fetch(req)),
    });

    const mcp = await oauthClient.connectMcpClient();
    try {
      const whoamiRes = await mcp.callTool({name: 'whoami', arguments: {}});
      const whoami = whoamiRes.structuredContent as {sub: string; scopes: string[]; issuer: string};
      expect(whoami.sub).toBe('usr_alice_oauth');
      expect(whoami.scopes).toEqual(['mcp:tools', 'mcp:payments']);
      expect(whoami.issuer).toBe('https://oauth-shop.example');

      const firstPaid = await mcp.callTool({
        name: 'run_analysis',
        arguments: {topic: 'SF public courts', session_id: 'ana-1'},
      });
      const handoff = JSON.parse((firstPaid.content as Array<{text: string}>)[0]!.text) as {
        status: string;
        checkout_id: string;
        maximum_total_cents: number;
      };
      expect(handoff.status).toBe('payment_required');
      expect(handoff.maximum_total_cents).toBe(250);
      expect(mockLane.checkouts.get(handoff.checkout_id)?.ownerSub).toBe('usr_alice_oauth');

      mockLane.approve(handoff.checkout_id);

      const secondPaid = await mcp.callTool({
        name: 'run_analysis',
        arguments: {topic: 'SF public courts', session_id: 'ana-1'},
      });
      expect(secondPaid.isError, JSON.stringify(secondPaid)).toBeFalsy();
      const paidData = secondPaid.structuredContent as {caller_sub: string; topic: string};
      expect(paidData.caller_sub).toBe('usr_alice_oauth');
      expect(paidData.topic).toBe('SF public courts');

      const firstMetered = await mcp.callTool({
        name: 'start_metered_job',
        arguments: {session_id: 'job-1', items: ['a', 'b', 'c']},
      });
      const meteredHandoff = JSON.parse((firstMetered.content as Array<{text: string}>)[0]!.text) as {
        status: string;
        checkout_id: string;
        maximum_total_cents: number;
      };
      expect(meteredHandoff.status).toBe('payment_required');
      expect(meteredHandoff.maximum_total_cents).toBe(150);

      mockLane.approve(meteredHandoff.checkout_id);

      const secondMetered = await mcp.callTool({
        name: 'start_metered_job',
        arguments: {session_id: 'job-1', items: ['a', 'b', 'c']},
      });
      expect(secondMetered.isError, JSON.stringify(secondMetered)).toBeFalsy();
      const meteredResult = (secondMetered.structuredContent ??
        JSON.parse((secondMetered.content as Array<{text: string}>)[0]!.text)) as {
        processed_count: number;
        total_cents: number;
      };
      expect(meteredResult.processed_count).toBe(3);
      expect(meteredResult.total_cents).toBe(150);
      expect(mockLane.charges).toHaveLength(4);
    } finally {
      await mcp.close();
    }
  });

  it('supports HTTPS CIMD client attribution, refresh-token rotation, and client_credentials M2M grant', async () => {
    let clockMs = Date.now();
    const merchantKey = await generateLaneKeyPair({kid: 'oauth-srv-3'});
    const mockLane = await createMockLaneProcessor(merchantKey);
    const app = await createOAuthPaidServer({
      resource: RESOURCE,
      clientId: 'lane_cid_test_1',
      clientSecret: 'lane_cs_test_1',
      signingKeys: merchantKey,
      fetchImpl: mockLane.fetchImpl,
      devAuthServer: {
        defaultSubject: 'usr_cimd_user',
        accessTokenTtlSeconds: 60,
        now: () => clockMs,
        clients: [
          {
            clientId: 'm2m_worker_1',
            clientSecret: 'm2m_secret_1',
            tokenEndpointAuthMethod: 'client_secret_basic',
            allowedScopes: ['mcp:tools', 'mcp:payments'],
          },
        ],
      },
    });

    const appFetch: typeof fetch = (input, init) => app.fetch(new Request(input, init));
    const cimdClientId = 'https://agent.acme.example/.well-known/oauth-client.json';
    const cimdClient = new OAuthMcpClient({
      mcpUrl: RESOURCE,
      clientId: cimdClientId,
      redirectUri: 'http://127.0.0.1:43210/callback',
      fetchImpl: appFetch,
      now: () => clockMs,
      authorize: makeRedirectFollowAuthorizer((req) => app.fetch(req)),
    });

    const firstToken = await cimdClient.getAccessToken();
    expect(firstToken.refreshToken).toBeTruthy();
    const mcpCimd = await cimdClient.connectMcpClient();
    try {
      const whoami = (await mcpCimd.callTool({name: 'whoami', arguments: {}})).structuredContent as {
        sub: string;
        client_resource: string | null;
      };
      expect(whoami.sub).toBe('usr_cimd_user');
      expect(whoami.client_resource).toBe(cimdClientId);

      const handoffRes = await mcpCimd.callTool({name: 'run_analysis', arguments: {topic: 'CIMD test'}});
      const handoff = JSON.parse((handoffRes.content as Array<{text: string}>)[0]!.text) as {checkout_id: string};
      expect(mockLane.checkouts.get(handoff.checkout_id)?.clientResource).toBe(cimdClientId);
    } finally {
      await mcpCimd.close();
    }

    clockMs += 45_000;
    const rotated = await cimdClient.getAccessToken();
    expect(rotated.accessToken).not.toBe(firstToken.accessToken);
    expect(rotated.refreshToken).not.toBe(firstToken.refreshToken);

    const m2mClient = new OAuthMcpClient({
      mcpUrl: RESOURCE,
      grantType: 'client_credentials',
      clientId: 'm2m_worker_1',
      clientSecret: 'm2m_secret_1',
      fetchImpl: appFetch,
      now: () => clockMs,
    });
    const mcpM2M = await m2mClient.connectMcpClient();
    try {
      const whoami = (await mcpM2M.callTool({name: 'whoami', arguments: {}})).structuredContent as {
        sub: string;
        client_id: string;
        client_resource: string | null;
      };
      expect(whoami.sub).toBe('m2m_worker_1');
      expect(whoami.client_id).toBe('m2m_worker_1');
      expect(whoami.client_resource).toBeNull();
    } finally {
      await mcpM2M.close();
    }
  });

  it('rejects PKCE mismatch, replayed authorization codes, wrong audience, tampered JWTs, and missing scopes', async () => {
    const devAs = await createDevOAuthServer({
      issuer: 'https://as.example',
      allowedResources: [RESOURCE.href],
      supportedScopes: ['mcp:tools', 'mcp:payments'],
    });
    const dcrRes = await devAs.handle(
      new Request('https://as.example/register', {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({redirect_uris: ['http://127.0.0.1:9999/callback']}),
      }),
    );
    expect(dcrRes?.status).toBe(201);
    const {client_id: clientId} = (await dcrRes!.json()) as {client_id: string};

    const pkce = generatePkcePair();
    const authUrl = new URL('https://as.example/authorize');
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:9999/callback');
    authUrl.searchParams.set('code_challenge', pkce.codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('resource', RESOURCE.href);
    authUrl.searchParams.set('scope', 'mcp:tools');

    const redirectRes = await devAs.handle(new Request(authUrl.href));
    const code = new URL(redirectRes!.headers.get('location')!).searchParams.get('code')!;

    const wrongVerifier = await devAs.handle(
      new Request('https://as.example/token', {
        method: 'POST',
        headers: {'content-type': 'application/x-www-form-urlencoded'},
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: clientId,
          code,
          redirect_uri: 'http://127.0.0.1:9999/callback',
          code_verifier: 'wrong-pkce-verifier',
          resource: RESOURCE.href,
        }).toString(),
      }),
    );
    expect(wrongVerifier?.status).toBe(400);

    const replayRes = await devAs.handle(
      new Request('https://as.example/token', {
        method: 'POST',
        headers: {'content-type': 'application/x-www-form-urlencoded'},
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: clientId,
          code,
          redirect_uri: 'http://127.0.0.1:9999/callback',
          code_verifier: pkce.codeVerifier,
          resource: RESOURCE.href,
        }).toString(),
      }),
    );
    expect(replayRes?.status).toBe(400);

    const verifier = createOAuthTokenVerifier({
      issuer: 'https://as.example',
      resource: RESOURCE,
      jwks: devAs.jwks,
    });
    const rogueKeys = await generateKeyPair('ES256', {extractable: true});
    const rogueJwk = await exportJWK(rogueKeys.publicKey);
    expect(rogueJwk.kty).toBe('EC');

    const forgedJwt = await new SignJWT({scope: 'mcp:tools'})
      .setProtectedHeader({alg: 'ES256', kid: 'rogue'})
      .setIssuer('https://as.example')
      .setSubject('usr_forged')
      .setAudience(RESOURCE.href)
      .setExpirationTime('5m')
      .sign(rogueKeys.privateKey);
    await expect(verifier.verifyBearerToken(forgedJwt)).rejects.toBeInstanceOf(OAuthVerificationError);

    const wrongAudServer = await createDevOAuthServer({
      issuer: 'https://as.example',
      allowedResources: ['https://other-server.example/mcp'],
      supportedScopes: ['mcp:tools'],
    });
    const wrongAudVerifier = createOAuthTokenVerifier({
      issuer: 'https://as.example',
      resource: RESOURCE,
      jwks: wrongAudServer.jwks,
    });
    wrongAudServer.registerClient({
      clientId: 'c1',
      clientSecret: 's1',
      tokenEndpointAuthMethod: 'client_secret_basic',
    });
    const wrongAudTokenRes = await wrongAudServer.handle(
      new Request('https://as.example/token', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: `Basic ${Buffer.from('c1:s1').toString('base64')}`,
        },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          resource: 'https://other-server.example/mcp',
        }).toString(),
      }),
    );
    const {access_token: wrongAudJwt} = (await wrongAudTokenRes!.json()) as {access_token: string};
    await expect(wrongAudVerifier.verifyBearerToken(wrongAudJwt)).rejects.toBeInstanceOf(OAuthVerificationError);

    const merchantKey = await generateLaneKeyPair({kid: 'oauth-srv-4'});
    const mockLane = await createMockLaneProcessor(merchantKey);
    const app = await createOAuthPaidServer({
      resource: RESOURCE,
      clientId: 'lane_cid_test_1',
      clientSecret: 'lane_cs_test_1',
      signingKeys: merchantKey,
      fetchImpl: mockLane.fetchImpl,
      devAuthServer: {defaultSubject: 'usr_readonly'},
    });
    const readOnlyClient = new OAuthMcpClient({
      mcpUrl: RESOURCE,
      scopes: ['mcp:tools'],
      fetchImpl: (input, init) => app.fetch(new Request(input, init)),
      authorize: makeRedirectFollowAuthorizer((req) => app.fetch(req)),
    });
    const mcp = await readOnlyClient.connectMcpClient();
    try {
      const denied = await mcp.callTool({name: 'run_analysis', arguments: {topic: 'denied'}});
      expect(denied.isError).toBe(true);
      expect((denied.content as Array<{text: string}>)[0]!.text).toContain('insufficient_scope');
    } finally {
      await mcp.close();
    }
  });

  it('contains zero single-line prose comments across template source files', () => {
    const dirUrl = new URL('./', import.meta.url);
    const files = readdirSync(dirUrl).filter((f) => f.endsWith('.ts'));
    for (const file of files) {
      const content = readFileSync(new URL(file, dirUrl), 'utf8');
      const commentLines = content
        .split('\n')
        .map((line, idx) => ({line, num: idx + 1}))
        .filter(({line}) => /^\s*\/\//.test(line));
      expect(commentLines, `Unexpected // comment in ${file}`).toEqual([]);
    }
  });
});
