/**
 * @file The `@getonlane/mcp-payments/signing` entry point: merchant signing keys (`generateLaneKeyPair`,
 * `exportPublicJwks`), their types, the signing hook config (`SignerConfig`) and `Ap2CryptoError`.
 */

export type {SignerConfig} from './signer/signers.js';
export {
  Ap2CryptoError,
  exportPublicJwks,
  generateLaneKeyPair,
  type LaneCryptoKey,
  type LaneKeyPair,
} from './lib/crypto.js';
