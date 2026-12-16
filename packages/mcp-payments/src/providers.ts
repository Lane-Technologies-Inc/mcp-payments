/**
 * @file The `@getonlane/mcp-payments/providers` entry point: the built-in processor and wallet entries, the hosted card
 * checkout payment method, `defineProvider` for any other entry, and the request header types of a processor channel. The conformance suite of a processor is
 * `@getonlane/mcp-payments/providers/conformance`.
 */

export {type RequestHeaderContext, type RequestHeaders} from './transport/auth.js';
export {defineProvider, HOSTED_CARD_CHECKOUT, LANE_PROCESSOR, LANE_WALLET, type PaymentMethod, type Provider} from './transport/providers.js';
