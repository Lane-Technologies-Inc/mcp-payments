import type {ResolveCaller} from '@getonlane/mcp-payments';

type AuthInfo = {extra?: Record<string, unknown>};

/**
 * For a server whose own middleware already verifies the bearer token and sets authInfo.
 * Have the verifier put the stable user id in extra.sub. A clientId names the app, not the buyer.
 */
export function mcpAuthInfo(): ResolveCaller<unknown> {
  return ctx => {
    const {authInfo, http} = (ctx ?? {}) as {authInfo?: AuthInfo; http?: {authInfo?: AuthInfo}};
    const sub = (authInfo ?? http?.authInfo)?.extra?.sub;
    return typeof sub === 'string' && sub ? {sub} : null;
  };
}
