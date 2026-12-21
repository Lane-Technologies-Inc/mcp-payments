import type {ResolveCaller} from '@getonlane/mcp-payments';

// Bind AuthKit's withAuth() to the active request. Keep organization checks in middleware.
export function workos<C>(withAuth: (ctx: C) => Promise<{user: {id: string} | null}>): ResolveCaller<C> {
  return async ctx => {
    const sub = (await withAuth(ctx)).user?.id;
    return sub ? {sub} : null;
  };
}
