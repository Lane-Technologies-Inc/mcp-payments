/**
 * @file The provider registry of the SDK: `defineProvider` and `defineProviderRegistry`, which read the protobuf JSON
 * of `mcp_payments.registry.v1` into the frozen proto `Provider` form and refuse an entry that the SDK cannot use,
 * `checkProvider`, which holds those checks, and the built-in entries of `src/providers.json`.
 */

import {fromJson, type DescMessage, type JsonValue as ProtoJsonValue, type MessageShape} from '@bufbuild/protobuf';
import {
  AuthScheme,
  Protocol,
  ProviderRegistrySchema,
  ProviderSchema,
  Role,
  type Provider as ProtoProvider,
} from '@getonlane/mcp-payments-proto/registry/v1';
import spec from '../providers.json' with {type: 'json'};
import {API_VERSION} from '../definitions.js';
import {safeScheme} from '../lib/common.js';
import {SERVICES} from './services.js';

export {AuthScheme};

/**
 * One provider of one role (`mcp_payments.registry.v1.Provider`): what a client needs to open a channel to a
 * processor, and the keys that verify what the provider signs.
 */
export type Provider = ProtoProvider;

/** The protobuf JSON of a message: its text, or the parsed object, such as an imported JSON file. */
type ProtoJson = string | object;

const ID = /^[a-z0-9][a-z0-9._-]*$/;
const HEADER_NAME = /^[a-zA-Z0-9-]+$/;
const AUTH_SCHEMES: ReadonlySet<number> = new Set([
  AuthScheme.UNSPECIFIED,
  AuthScheme.BEARER_API_KEY,
  AuthScheme.NONE,
  AuthScheme.API_KEY_HEADER,
  AuthScheme.BASIC,
  AuthScheme.OAUTH2_CLIENT_CREDENTIALS,
  AuthScheme.MTLS,
  AuthScheme.HMAC_SHA256,
]);
const KNOWN_SERVICES: ReadonlySet<string> = new Set(Object.values(SERVICES).map((s) => s.typeName));

const roleLabel = (role: Role): string => (role === Role.PROCESSOR ? 'processor' : role === Role.WALLET ? 'wallet' : String(role));

const refuse = (at: string, field: string, why: string): never => {
  throw new TypeError(`${at}.${field} ${why}`);
};

const blank = (text: unknown): boolean => typeof text !== 'string' || text.trim() === '';

function checkUrl(at: string, field: string, text: unknown): void {
  const url = typeof text === 'string' ? URL.parse(text) : null;
  if (!url) return refuse(at, field, 'is not a URL');
  if (url.username !== '' || url.password !== '') refuse(at, field, 'carries credentials, which fetch refuses');
  if (!safeScheme(url)) refuse(at, field, 'must use https, or http on localhost');
}

/**
 * Answers `provider` when the SDK can use it, else throws a `TypeError` that names the field under `at` and echoes no
 * value. Every entry needs a lower-case `id`, `Role.PROCESSOR` or `Role.WALLET` (`role` when given), `keys` with a
 * non-blank `issuer` and an https `jwks_url`, and an https `merchant_jwks_url` with `{merchant_id}` when it names one.
 * A processor needs `Protocol.CONNECT`, a known `AuthScheme`, the `api_version` of this SDK, a non-blank
 * `api_version_header`, an https `base_url`, an https `hosted_checkout_url` when it names one, a non-blank issuer and an https
 * `jwks_url` for a `hosted_wallet`, only services of `mcp_payments.processor.v1`, and no `wallet`. A wallet needs a non-blank `wallet.approval_mcp_tool`, no `processor`,
 * and an https `base_url` when it names one. Https also admits http on localhost; a URL with credentials is refused.
 */
export function checkProvider(provider: Provider, at: string, role?: Role | 'processor' | 'wallet'): Provider {
  if (typeof provider !== 'object' || provider === null) return refuse(at, 'role', 'is missing: the entry is not a provider');
  if (typeof provider.id !== 'string' || !ID.test(provider.id)) refuse(at, 'id', 'is not a lower-case identifier');
  if (provider.role !== Role.PROCESSOR && provider.role !== Role.WALLET) refuse(at, 'role', 'is neither processor nor wallet');
  const expectedRole = role === 'processor' ? Role.PROCESSOR : role === 'wallet' ? Role.WALLET : role;
  if (expectedRole !== undefined && provider.role !== expectedRole) {
    refuse(at, 'role', `is ${roleLabel(provider.role)}; this entry must be a ${roleLabel(expectedRole)}`);
  }
  const {keys} = provider;
  if (!keys) return refuse(at, 'keys', 'is missing: nothing could verify what the provider signs');
  if (blank(keys.issuer)) refuse(at, 'keys.issuer', 'is blank');
  checkUrl(at, 'keys.jwks_url', keys.jwksUrl);
  if (keys.merchantJwksUrl !== undefined) {
    checkUrl(at, 'keys.merchant_jwks_url', keys.merchantJwksUrl);
    if (!keys.merchantJwksUrl.includes('{merchant_id}')) refuse(at, 'keys.merchant_jwks_url', 'has no {merchant_id}');
  }
  if (provider.role === Role.WALLET) {
    if (provider.processor) refuse(at, 'processor', 'is set on a wallet');
    if (!provider.wallet || blank(provider.wallet.approvalMcpTool)) refuse(at, 'wallet.approval_mcp_tool', 'is blank: an agent could not start the approval');
    if (provider.baseUrl !== '') checkUrl(at, 'base_url', provider.baseUrl);
    return provider;
  }
  if (provider.wallet) refuse(at, 'wallet', 'is set on a processor');
  if (provider.protocol !== Protocol.CONNECT) refuse(at, 'protocol', 'is not connect, the one protocol that this SDK speaks');
  if (!AUTH_SCHEMES.has(provider.authScheme)) refuse(at, 'auth_scheme', 'is a scheme that this SDK does not know');
  if (provider.auth !== undefined) {
    if (provider.auth.headerName !== undefined && (blank(provider.auth.headerName) || !HEADER_NAME.test(provider.auth.headerName.trim()))) {
      refuse(at, 'auth.header_name', 'is not a valid HTTP header name');
    }
    if (provider.auth.tokenUrl !== undefined) checkUrl(at, 'auth.token_url', provider.auth.tokenUrl);
    if (provider.auth.timestampHeader !== undefined && (blank(provider.auth.timestampHeader) || !HEADER_NAME.test(provider.auth.timestampHeader.trim()))) {
      refuse(at, 'auth.timestamp_header', 'is not a valid HTTP header name');
    }
    if (provider.auth.keyIdHeader !== undefined && (blank(provider.auth.keyIdHeader) || !HEADER_NAME.test(provider.auth.keyIdHeader.trim()))) {
      refuse(at, 'auth.key_id_header', 'is not a valid HTTP header name');
    }
    for (const [i, scope] of (provider.auth.scopes ?? []).entries()) {
      if (blank(scope)) refuse(at, `auth.scopes[${i}]`, 'is blank');
    }
  }
  if (provider.apiVersion !== API_VERSION) refuse(at, 'api_version', `is not ${API_VERSION}, the version that this SDK speaks`);
  if (blank(provider.apiVersionHeader)) refuse(at, 'api_version_header', 'is blank');
  checkUrl(at, 'base_url', provider.baseUrl);
  if (provider.processor?.hostedCheckoutUrl !== undefined) checkUrl(at, 'processor.hosted_checkout_url', provider.processor.hostedCheckoutUrl);
  if (provider.processor?.hostedWallet !== undefined) {
    if (blank(provider.processor.hostedWallet.issuer)) refuse(at, 'processor.hosted_wallet.issuer', 'is blank');
    checkUrl(at, 'processor.hosted_wallet.jwks_url', provider.processor.hostedWallet.jwksUrl);
  }
  for (const [i, s] of (provider.processor?.services ?? []).entries()) {
    if (!KNOWN_SERVICES.has(s)) refuse(at, `processor.services[${i}]`, 'is not a service of mcp_payments.merchant.v1 or mcp_payments.processor.v1');
  }
  return provider;
}

const JSON_ERROR = /^cannot decode (field|message|enum) mcp_payments\.registry\.v1\.([\w.]+) from JSON: (key "[^"]*" is unknown)?/;

function parse<D extends DescMessage>(schema: D, input: ProtoJson, at: string): MessageShape<D> {
  let json: unknown = input;
  if (typeof input === 'string') {
    try {
      json = JSON.parse(input);
    } catch {
      throw new TypeError(`${at} is not JSON`);
    }
  }
  try {
    return fromJson(schema, json as ProtoJsonValue);
  } catch (err) {
    const m = JSON_ERROR.exec(err instanceof Error ? err.message : '');
    const why = !m ? 'is not an object' : m[3] ? m[3] : m[1] === 'field' ? 'has the wrong type' : 'has a value that this SDK does not know';
    throw new TypeError(`${at} is not protobuf JSON of ${schema.typeName}: ${m ? `${m[2]} ` : ''}${why}`);
  }
}

function frozen<T>(value: T): T {
  if (typeof value !== 'object' || value === null) return value;
  for (const v of Object.values(value)) frozen(v);
  return Object.freeze(value);
}

/**
 * Reads one provider entry, the protobuf JSON of a `mcp_payments.registry.v1.Provider` as text or as an object, and
 * answers the frozen proto `Provider` for `createLanePayments` (`provider`, `wallets`) and `channelFor`. Throws a
 * `TypeError` that names the field and echoes no value for JSON that is not a `Provider` (an unknown field too) and
 * for an entry that `checkProvider` refuses. It fetches nothing: the merchant reads the document itself.
 */
export function defineProvider(input: ProtoJson): Provider {
  return frozen(checkProvider(parse(ProviderSchema, input, 'provider'), 'provider'));
}

/**
 * Reads a whole `mcp_payments.registry.v1.ProviderRegistry` document, as text or as an object, and answers its
 * entries in order, each checked as `defineProvider` checks one. Throws a `TypeError` that names `providers[i]` and the
 * field, also for an entry that repeats the role and the id of an earlier one.
 */
export function defineProviderRegistry(input: ProtoJson): readonly Provider[] {
  const providers = parse(ProviderRegistrySchema, input, 'registry').providers;
  const seen = new Map<string, number>();
  for (const [i, p] of providers.entries()) {
    checkProvider(p, `providers[${i}]`);
    const key = `${p.role}:${p.id}`;
    if (seen.has(key)) refuse(`providers[${i}]`, 'id', `repeats the role and the id of providers[${seen.get(key)}]`);
    seen.set(key, i);
  }
  return frozen(providers);
}

const BUILT_IN = defineProviderRegistry(spec);

const builtIn = (role: Role, id: string): Provider => {
  const found = BUILT_IN.find((p) => p.role === role && p.id === id);
  if (!found) throw new TypeError(`src/providers.json has no ${roleLabel(role)} "${id}"`);
  return found;
};

/** Lane as a processor: the default provider of `createLanePayments`. */
export const LANE_PROCESSOR: Provider = builtIn(Role.PROCESSOR, 'lane');
/** Lane's wallet, which issues the payment mandates that a buyer signs: a default payment method of `createLanePayments`. */
export const LANE_WALLET: Provider = builtIn(Role.WALLET, 'lane');

/**
 * The hosted card checkout of the processor: the buyer pays with a card on the page of the processor's hosted wallet.
 * A default payment method of `createLanePayments` when the processor hosts a wallet.
 */
export const HOSTED_CARD_CHECKOUT = 'hosted_card';

/** One payment method that a merchant accepts: a wallet entry of `defineProvider`, such as `LANE_WALLET`, or `HOSTED_CARD_CHECKOUT`. */
export type PaymentMethod = Provider | typeof HOSTED_CARD_CHECKOUT;
