/**
 * @file The `@getonlane/mcp-payments/providers` entry point: the built-in processor and wallet entries, `defineProvider`
 * for any other entry, and the request header types of a processor channel. The conformance suite of a processor is
 * `@getonlane/mcp-payments/providers/conformance`.
 */

export {type RequestHeaderContext, type RequestHeaders} from './transport/auth.js';
export {defineProvider, LANE_PROCESSOR, LANE_WALLET, type Provider} from './transport/providers.js';
