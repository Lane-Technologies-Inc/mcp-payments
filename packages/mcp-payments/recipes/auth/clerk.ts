import type {ResolveCaller} from '@getonlane/mcp-payments';

// Pass the request's server-side Clerk auth() or getAuth(req) through this callback.
export function clerk<C>(auth: (ctx: C) => Promise<{userId: string | null}>): ResolveCaller<C> {
  return async ctx => {
    const {userId} = await auth(ctx);
    return userId ? {sub: userId} : null;
  };
}
