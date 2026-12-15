import {existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, resolve} from 'node:path';
import {describe, expect, it} from 'vitest';
import {
  MERCHANT_SERVICES,
  PAYMENT_PROCESSOR_SERVICES,
  SERVICES,
  SERVICE_CODEGEN,
  SERVICE_DEFINITIONS,
  WALLET_SERVICES,
} from './services.js';

const require = createRequire(import.meta.url);
const PROTO_PKG_DIR = dirname(require.resolve('@getonlane/mcp-payments-proto/package.json'));

describe('service definitions and codegen provenance', () => {
  it('exposes the 10 processor services across two domains, and the wallet CheckoutService apart, with matching proto source files', () => {
    expect(Object.keys(MERCHANT_SERVICES)).toHaveLength(7);
    expect(Object.keys(PAYMENT_PROCESSOR_SERVICES)).toHaveLength(3);
    expect(WALLET_SERVICES.walletCheckout.typeName).toBe('mcp_payments.wallet.v1.CheckoutService');
    expect(Object.keys(SERVICES)).toHaveLength(10);
    expect(SERVICE_DEFINITIONS).toHaveLength(10);

    expect(SERVICE_CODEGEN).toEqual({
      packageName: '@getonlane/mcp-payments-proto',
      command: 'buf generate',
      bufConfig: 'buf.yaml',
      genConfig: 'buf.gen.yaml',
      plugin: '@bufbuild/protoc-gen-es',
      protoRoot: 'proto',
      generatedRoot: 'src/gen',
    });

    expect(existsSync(resolve(PROTO_PKG_DIR, SERVICE_CODEGEN.bufConfig))).toBe(true);
    expect(existsSync(resolve(PROTO_PKG_DIR, SERVICE_CODEGEN.genConfig))).toBe(true);

    const byDomain = {merchant: 0, payment_processor: 0};
    for (const def of SERVICE_DEFINITIONS) {
      byDomain[def.domain] += 1;
      const tier = def.domain === 'merchant' ? 'merchant' : 'processor';
      expect(SERVICES[def.key]).toBe(def.service);
      expect(def.typeName).toBe(`mcp_payments.${tier}.v1.${def.name}`);
      expect(def.protoPackage).toBe(`mcp_payments.${tier}.v1`);
      expect(def.generatedModule).toBe(`@getonlane/mcp-payments-proto/${tier}/v1`);
      expect(existsSync(resolve(PROTO_PKG_DIR, def.protoFile))).toBe(true);
      expect(def.methods.length).toBeGreaterThan(0);
      for (const method of def.methods) {
        expect(method.path).toBe(`/${def.typeName}/${method.name}`);
        expect(method.inputType.startsWith(`mcp_payments.${tier}.v1.`)).toBe(true);
        expect(method.outputType.startsWith(`mcp_payments.${tier}.v1.`)).toBe(true);
        expect(['unspecified', 'no_side_effects', 'idempotent']).toContain(method.idempotency);
      }
    }
    expect(byDomain).toEqual({merchant: 7, payment_processor: 3});
  });

  it('maps each domain to its protobuf source file and exposes method idempotency', () => {
    const byName = Object.fromEntries(SERVICE_DEFINITIONS.map((d) => [d.typeName, d]));
    expect(byName['mcp_payments.merchant.v1.CheckoutService']?.protoFile).toBe('proto/mcp_payments/merchant/v1/merchant.proto');
    expect(byName['mcp_payments.processor.v1.CheckoutService']?.protoFile).toBe('proto/mcp_payments/processor/v1/payment_processor.proto');
    expect(byName['mcp_payments.wallet.v1.CheckoutService']).toBeUndefined();

    const getCheckout = byName['mcp_payments.merchant.v1.CheckoutService']?.methods.find((m) => m.name === 'GetCheckout');
    expect(getCheckout).toEqual({
      name: 'GetCheckout',
      localName: 'getCheckout',
      path: '/mcp_payments.merchant.v1.CheckoutService/GetCheckout',
      inputType: 'mcp_payments.merchant.v1.GetCheckoutRequest',
      outputType: 'mcp_payments.merchant.v1.GetCheckoutResponse',
      idempotency: 'no_side_effects',
    });
    expect(byName['mcp_payments.merchant.v1.QuoteService']?.methods.find((m) => m.name === 'FreezeQuote')?.idempotency).toBe('idempotent');
    expect(byName['mcp_payments.merchant.v1.CheckoutService']?.methods.find((m) => m.name === 'OpenCheckout')?.idempotency).toBe('idempotent');

    const archiveLineItem = byName['mcp_payments.merchant.v1.LineItemService']?.methods.find((m) => m.name === 'ArchiveLineItem');
    expect(archiveLineItem?.idempotency).toBe('idempotent');
  });
});
