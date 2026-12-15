import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {delimiter, join} from 'node:path';
import {create, fromBinary, fromJson, toBinary, toJson} from '@bufbuild/protobuf';
import {describe, expect, it} from 'vitest';
import {
  BillingService,
  BuyerVaultService,
  CartService,
  CheckoutService,
  CreateSessionRequestSchema,
  DisputeService,
  IdentityService,
  LineItemService,
  MandateSigningService,
  PaymentMethodService,
  ProcessorBillingService,
  ProcessorDisputeService,
  ProcessorSessionService,
  ProviderSchema,
  RefusalCode,
  RefusalSchema,
  WalletService,
} from './index.js';

const root = join(__dirname, '..');
const bin = join(root, 'node_modules', '.bin');

const ALL_SERVICES = [
  CartService,
  LineItemService,
  CheckoutService,
  BillingService,
  IdentityService,
  PaymentMethodService,
  DisputeService,
  MandateSigningService,
  ProcessorSessionService,
  ProcessorBillingService,
  BuyerVaultService,
  ProcessorDisputeService,
  WalletService,
] as const;

describe('@getonlane/mcp-payments-proto', () => {
  it('exposes only @bufbuild/protobuf as a runtime dependency', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies)).toEqual(['@bufbuild/protobuf']);
  });

  it('defines 13 focused services and 54 unary RPCs', () => {
    expect(ALL_SERVICES).toHaveLength(13);
    const totalRpcs = ALL_SERVICES.reduce((sum, s) => sum + s.methods.length, 0);
    expect(totalRpcs).toBe(54);
  });

  it('round-trips protobuf binary and JSON serialization', () => {
    const req = create(CreateSessionRequestSchema, {
      checkoutId: 'chk_proto_test',
      cartMandateJws: 'header.payload.sig',
    });
    const decoded = fromBinary(CreateSessionRequestSchema, toBinary(CreateSessionRequestSchema, req));
    expect(decoded.checkoutId).toBe('chk_proto_test');
    expect(decoded.cartMandateJws).toBe('header.payload.sig');

    const refusal = create(RefusalSchema, {code: RefusalCode.NOT_FOUND, message: 'missing'});
    const json = toJson(RefusalSchema, refusal);
    const roundTripped = fromJson(RefusalSchema, json);
    expect(roundTripped.code).toBe(RefusalCode.NOT_FOUND);
    expect(roundTripped.message).toBe('missing');

    const provider = fromJson(ProviderSchema, {
      id: 'acme',
      displayName: 'Acme',
      role: 'ROLE_PROCESSOR',
      baseUrl: 'https://pay.acme.example',
      protocol: 'PROTOCOL_CONNECT',
      authScheme: 'AUTH_SCHEME_BEARER_API_KEY',
      apiVersion: '2026-12-08',
      apiVersionHeader: 'mcp-payments-version',
    });
    expect(provider.id).toBe('acme');
  });

  it('passes buf lint and proto:check', () => {
    const env = {...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`};
    execFileSync(join(bin, 'buf'), ['lint'], {cwd: root, env, stdio: 'pipe'});
    const localProtoCheck = join(root, '.github/scripts/proto-check.mjs');
    const protoCheck = existsSync(localProtoCheck)
      ? localProtoCheck
      : join(root, '../../.github/scripts/proto-check.mjs');
    execFileSync(process.execPath, [protoCheck], {cwd: root, env, stdio: 'pipe'});
  });
});
