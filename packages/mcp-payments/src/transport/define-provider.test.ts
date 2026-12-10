import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {AuthScheme, Protocol, Role} from '@getonlane/mcp-payments-proto/registry/v1';
import {describe, expect, it} from 'vitest';
import {API_VERSION} from '../definitions.js';
import {defineProvider, LANE_PROCESSOR, LANE_WALLET, type Provider} from '../index.js';
import {defineProviderRegistry} from './providers.js';
import {channelFor} from './connect.js';

const ACME_PROCESSOR = {
  id: 'acme',
  displayName: 'Acme Pay',
  role: 'ROLE_PROCESSOR',
  baseUrl: 'https://api.acme-pay.example',
  protocol: 'PROTOCOL_CONNECT',
  authScheme: 'AUTH_SCHEME_BEARER_API_KEY',
  apiVersion: API_VERSION,
  apiVersionHeader: 'acme-pay-version',
  keys: {
    issuer: 'https://acme-pay.example/processor',
    jwksUrl: 'https://acme-pay.example/keys.json',
    merchantJwksUrl: 'https://acme-pay.example/merchants/{merchant_id}/keys.json',
  },
  processor: {hostedCheckoutUrl: 'https://checkout.acme-pay.example/ap2', services: ['mcp_payments.processor.v1.ProcessorSessionService']},
};

const ACME_WALLET = {
  id: 'acme',
  displayName: 'Acme Wallet',
  role: 'ROLE_WALLET',
  protocol: 'PROTOCOL_CONNECT',
  authScheme: 'AUTH_SCHEME_BEARER_API_KEY',
  apiVersion: API_VERSION,
  apiVersionHeader: 'acme-pay-version',
  keys: {issuer: 'https://wallet.acme-pay.example', jwksUrl: 'https://wallet.acme-pay.example/keys.json'},
  wallet: {approvalMcpTool: 'acme_wallet.approve_checkout'},
};

const SECRET = 'hunter2-secret';
const without = <T extends object>(entry: T, key: keyof T): object => Object.fromEntries(Object.entries(entry).filter(([k]) => k !== key));
const refusal = (input: unknown): string => {
  try {
    defineProvider(input as never);
  } catch (err) {
    expect(err).toBeInstanceOf(TypeError);
    return (err as Error).message;
  }
  throw new Error('defineProvider accepted the entry');
};

describe('defineProvider', () => {
  it('reads the protobuf JSON of a processor entry, as an object or as text, into the frozen proto form', () => {
    const acme = defineProvider(ACME_PROCESSOR);
    expect(acme).toMatchObject({
      id: 'acme',
      displayName: 'Acme Pay',
      role: Role.PROCESSOR,
      baseUrl: 'https://api.acme-pay.example',
      protocol: Protocol.CONNECT,
      authScheme: AuthScheme.BEARER_API_KEY,
      apiVersion: API_VERSION,
      apiVersionHeader: 'acme-pay-version',
      keys: ACME_PROCESSOR.keys,
      processor: ACME_PROCESSOR.processor,
    });
    expect(defineProvider(JSON.stringify(ACME_PROCESSOR))).toEqual(acme);
    expect([acme, acme.keys, acme.processor, acme.processor!.services].every(Object.isFrozen)).toBe(true);
    expect(() => channelFor(acme, {auth: {type: 'bearer_api_key', apiKey: 'sk_test_acme'}})).not.toThrow();
  });

  it('reads every supported AuthScheme and optional AuthDetails metadata', () => {
    const oauth = defineProvider({
      ...ACME_PROCESSOR,
      authScheme: 'AUTH_SCHEME_OAUTH2_CLIENT_CREDENTIALS',
      auth: {tokenUrl: 'https://auth.acme-pay.example/oauth/token', scopes: ['payments:write']},
    });
    expect(oauth.authScheme).toBe(AuthScheme.OAUTH2_CLIENT_CREDENTIALS);
    expect(oauth.auth).toMatchObject({tokenUrl: 'https://auth.acme-pay.example/oauth/token', scopes: ['payments:write']});
    expect(Object.isFrozen(oauth.auth)).toBe(true);

    const apiKeyHeader = defineProvider({
      ...ACME_PROCESSOR,
      authScheme: 'AUTH_SCHEME_API_KEY_HEADER',
      auth: {headerName: 'x-acme-key'},
    });
    expect(apiKeyHeader.authScheme).toBe(AuthScheme.API_KEY_HEADER);
    expect(apiKeyHeader.auth?.headerName).toBe('x-acme-key');

    const hmac = defineProvider({
      ...ACME_PROCESSOR,
      authScheme: 'AUTH_SCHEME_HMAC_SHA256',
      auth: {headerName: 'x-acme-sig', timestampHeader: 'x-acme-ts', keyIdHeader: 'x-acme-kid'},
    });
    expect(hmac.authScheme).toBe(AuthScheme.HMAC_SHA256);
    expect(hmac.auth).toMatchObject({headerName: 'x-acme-sig', timestampHeader: 'x-acme-ts', keyIdHeader: 'x-acme-kid'});

    expect(defineProvider({...ACME_PROCESSOR, authScheme: 'AUTH_SCHEME_BASIC'}).authScheme).toBe(AuthScheme.BASIC);
    expect(defineProvider({...ACME_PROCESSOR, authScheme: 'AUTH_SCHEME_MTLS'}).authScheme).toBe(AuthScheme.MTLS);
    expect(defineProvider({...ACME_PROCESSOR, authScheme: 'AUTH_SCHEME_NONE'}).authScheme).toBe(AuthScheme.NONE);
  });

  it('reads a wallet entry, whose base URL stays empty', () => {
    expect(defineProvider(ACME_WALLET)).toMatchObject({id: 'acme', role: Role.WALLET, baseUrl: '', wallet: {approvalMcpTool: 'acme_wallet.approve_checkout'}});
  });

  it('refuses text that is not JSON, and JSON that is not a Provider, without echoing a value', () => {
    expect(refusal(`{"baseUrl": "https://u:${SECRET}@x.example"`)).not.toContain(SECRET);
    expect(refusal({...ACME_PROCESSOR, hostname: 'pay.acme.example'})).toMatch(/hostname/);
    const wrongType = refusal({...ACME_PROCESSOR, keys: {...ACME_PROCESSOR.keys, jwksUrl: [`https://u:${SECRET}@x.example`]}});
    expect(wrongType).toMatch(/jwks_url/);
    expect(wrongType).not.toContain(SECRET);
    expect(refusal({...ACME_PROCESSOR, role: `https://u:${SECRET}@x.example`})).not.toContain(SECRET);
    expect(refusal({...ACME_PROCESSOR, role: 'ROLE_UNSPECIFIED'})).toMatch(/role/);
    expect(refusal(`"https://u:${SECRET}@x.example"`)).not.toContain(SECRET);
  });

  it.each([
    ['id', {...ACME_PROCESSOR, id: 'Acme Pay'}],
    ['api_version', {...ACME_PROCESSOR, apiVersion: '2027-01-01'}],
    ['api_version_header', {...ACME_PROCESSOR, apiVersionHeader: ' '}],
    ['protocol', {...ACME_PROCESSOR, protocol: 'PROTOCOL_GRPC'}],
    ['base_url', {...ACME_PROCESSOR, baseUrl: 'not a url'}],
    ['base_url', {...ACME_PROCESSOR, baseUrl: 'http://api.acme-pay.example'}],
    ['base_url', {...ACME_PROCESSOR, baseUrl: `https://u:${SECRET}@api.acme-pay.example`}],
    ['keys', without(ACME_PROCESSOR, 'keys')],
    ['keys.issuer', {...ACME_PROCESSOR, keys: {...ACME_PROCESSOR.keys, issuer: ' '}}],
    ['keys.jwks_url', {...ACME_PROCESSOR, keys: {...ACME_PROCESSOR.keys, jwksUrl: 'ftp://acme-pay.example/keys.json'}}],
    ['keys.merchant_jwks_url', {...ACME_PROCESSOR, keys: {...ACME_PROCESSOR.keys, merchantJwksUrl: 'https://acme-pay.example/merchant/keys.json'}}],
    ['processor.hosted_checkout_url', {...ACME_PROCESSOR, processor: {...ACME_PROCESSOR.processor, hostedCheckoutUrl: `http://u:${SECRET}@checkout.acme-pay.example`}}],
    ['processor.services', {...ACME_PROCESSOR, processor: {services: ['acme.v1.PayService']}}],
    ['auth.header_name', {...ACME_PROCESSOR, authScheme: 'AUTH_SCHEME_API_KEY_HEADER', auth: {headerName: 'bad header!'}}],
    ['auth.token_url', {...ACME_PROCESSOR, authScheme: 'AUTH_SCHEME_OAUTH2_CLIENT_CREDENTIALS', auth: {tokenUrl: 'http://auth.acme-pay.example/token'}}],
    ['auth.timestamp_header', {...ACME_PROCESSOR, authScheme: 'AUTH_SCHEME_HMAC_SHA256', auth: {timestampHeader: ' '}}],
    ['auth.key_id_header', {...ACME_PROCESSOR, authScheme: 'AUTH_SCHEME_HMAC_SHA256', auth: {keyIdHeader: 'bad/name'}}],
    ['auth.scopes[0]', {...ACME_PROCESSOR, authScheme: 'AUTH_SCHEME_OAUTH2_CLIENT_CREDENTIALS', auth: {scopes: [' ']}}],
    ['wallet', {...ACME_PROCESSOR, wallet: {approvalMcpTool: 'acme_wallet.approve_checkout'}}],
  ])('refuses a processor entry whose %s it cannot use, naming the field and no credential', (field, entry) => {
    const message = refusal(entry);
    expect(message).toContain(field);
    expect(message).not.toContain(SECRET);
  });

  it.each([
    ['wallet.approval_mcp_tool', {...ACME_WALLET, wallet: {approvalMcpTool: ' '}}],
    ['wallet', without(ACME_WALLET, 'wallet')],
    ['keys', without(ACME_WALLET, 'keys')],
    ['keys.jwks_url', {...ACME_WALLET, keys: {issuer: 'https://wallet.acme-pay.example', jwksUrl: 'http://wallet.acme-pay.example/keys.json'}}],
    ['base_url', {...ACME_WALLET, baseUrl: 'http://wallet.acme-pay.example'}],
    ['processor', {...ACME_WALLET, processor: {services: []}}],
  ])('refuses a wallet entry whose %s it cannot use, naming the field', (field, entry) => {
    expect(refusal(entry)).toContain(field);
  });

  it('accepts http on localhost for a local processor', () => {
    expect(defineProvider({...ACME_PROCESSOR, baseUrl: 'http://localhost:8787'}).baseUrl).toBe('http://localhost:8787');
  });
});

describe('defineProviderRegistry', () => {
  it('reads every entry of a ProviderRegistry document through defineProvider, in order', () => {
    const entries = defineProviderRegistry({providers: [ACME_PROCESSOR, ACME_WALLET]});
    expect(entries).toEqual([defineProvider(ACME_PROCESSOR), defineProvider(ACME_WALLET)]);
    expect(Object.isFrozen(entries)).toBe(true);
    expect(defineProviderRegistry('{}')).toEqual([]);
  });

  it('names the index of an entry it refuses, and refuses two entries with one role and id', () => {
    expect(() => defineProviderRegistry({providers: [ACME_PROCESSOR, {...ACME_WALLET, wallet: {approvalMcpTool: ''}}]})).toThrow(/providers\[1\]\.wallet\.approval_mcp_tool/);
    expect(() => defineProviderRegistry({providers: [ACME_WALLET, ACME_WALLET]})).toThrow(/providers\[1\]/);
    expect(() => defineProviderRegistry({providers: [ACME_WALLET, ACME_WALLET]})).toThrow(TypeError);
  });

  it('builds the built-in Lane entries of src/providers.json through the same function', () => {
    const file = JSON.parse(readFileSync(join(__dirname, '../providers.json'), 'utf8')) as Parameters<typeof defineProviderRegistry>[0];
    const [processor, wallet] = defineProviderRegistry(file) as [Provider, Provider];
    expect([processor, wallet]).toEqual([LANE_PROCESSOR, LANE_WALLET]);
    expect([LANE_PROCESSOR.keys, LANE_WALLET.wallet].every(Object.isFrozen)).toBe(true);
  });
});
