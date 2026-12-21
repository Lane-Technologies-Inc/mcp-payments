import type {ResolveCaller} from '@getonlane/mcp-payments';

// Supply auth0.getSession(req) for the current request after enforcing its audience and scopes.
export function auth0<C>(getSession: (ctx: C) => Promise<{user: {sub: string}} | null>): ResolveCaller<C> {
  return async ctx => {
    const sub = (await getSession(ctx))?.user.sub;
    return sub ? {sub} : null;
  };
}
