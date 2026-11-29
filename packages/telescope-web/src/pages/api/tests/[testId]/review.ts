import { env } from 'cloudflare:workers';

import type { APIRoute } from 'astro';
import { requireAdmin } from '@/lib/auth';
import { reviewStoredResult } from '@/lib/storage/resultStore';
import { getResultAccess, resultNotAvailable } from '@/lib/utils/resultAccess';

export const prerender = false;

export const POST: APIRoute = async context => {
  const authError = await requireAdmin(context);
  if (authError) return authError;

  const access = getResultAccess(context);
  if (access?.visibility !== 'private') return resultNotAvailable();
  if (env.ENABLE_AI_RATING !== 'true' || !env.AI) {
    return new Response('Workers AI review is unavailable', { status: 503 });
  }

  const { testId } = access;
  const approval = await env.TELESCOPE_DB.prepare(
    `UPDATE tests SET private_review_approved_at = unixepoch()
     WHERE test_id = ? AND publication_state = 'committed' AND visibility = 'private'
       AND content_rating IN ('unknown', 'in_progress') AND private_review_approved_at IS NULL`,
  )
    .bind(testId)
    .run();
  if (approval.meta.changes > 0) {
    context.locals.cfContext.waitUntil(reviewStoredResult(testId));
  }
  return new Response(null, {
    status: 303,
    headers: {
      Location: `/results/${testId}`,
      'Cache-Control': 'private, no-store',
    },
  });
};
