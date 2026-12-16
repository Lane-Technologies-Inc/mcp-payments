/**
 * @file The `@getonlane/mcp-payments/signing` entry point, for a merchant that signs its mandates with its own key.
 */

export type {SignerConfig} from './signer/signers.js';
export {
  Ap2CryptoError,
  exportPublicJwks,
  generateLaneKeyPair,
  type LaneCryptoKey,
  type LaneKeyPair,
} from './lib/crypto.js';
