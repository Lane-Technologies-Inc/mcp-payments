import type {ResolveCaller} from '@getonlane/mcp-payments';
import {createRemoteJWKSet, jwtVerify} from 'jose';

// Use trusted server configuration for all three values. Supply only the request's bearer token.
export function customJwt<C>(token: (ctx: C) => string | undefined, jwks: URL, issuer: string, audience: string): ResolveCaller<C> {
  const keys = createRemoteJWKSet(jwks);
  return async ctx => {
    const bearer = token(ctx);
    if (!bearer) return null;
    const {payload} = await jwtVerify(bearer, keys, {issuer, audience, requiredClaims: ['sub', 'exp']});
    return payload.sub ? {sub: payload.sub} : null;
  };
}
