import { defineMiddleware } from 'astro:middleware';
import { env } from 'cloudflare:workers';

import { isAdminRequest } from '@/lib/auth';
import { createRequestPrisma } from '@/lib/prisma/request';
import { authorizeResult, resultNotAvailable } from '@/lib/utils/resultAccess';

/** Keep access/publication gates ahead of every result page and artifact route. */
export const onRequest = defineMiddleware(async (context, next) => {
  const prisma = createRequestPrisma(env.TELESCOPE_DB);
  context.locals.prisma = prisma;
  context.locals.isAdmin = await isAdminRequest(context.request, env);
  const { testId } = context.params;
  if (testId !== undefined) {
    const access = await authorizeResult(prisma, testId, context.locals.isAdmin);
    if (!access) return resultNotAvailable();
    context.locals.resultAccess = access;
  }
  const response = await next();
  if (
    context.locals.isAdmin &&
    (context.locals.resultAccess || context.routePattern === '/results')
  ) {
    const headers = new Headers(response.headers);
    headers.set('Cache-Control', 'private, no-store');
    headers.append('Vary', 'Cookie, Authorization');
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
  return response;
});
