import type { APIContext } from 'astro';

import type { PrismaClient } from '@/generated/prisma/client';
import { getTestAccess } from '@/lib/repositories/testRepository';
import type { ResultVisibility } from '@/lib/types/tests';
import { isValidTestId } from '@/lib/utils/security';

export interface ResultAccess {
  testId: string;
  visibility: ResultVisibility;
}

export async function authorizeResult(
  prisma: PrismaClient,
  testId: string,
  isAdmin: boolean,
): Promise<ResultAccess | undefined> {
  if (!isValidTestId(testId)) return undefined;
  const access = await getTestAccess(prisma, testId);
  if (access?.publication_state !== 'committed') return undefined;
  const { visibility } = access;
  if (visibility === 'public' || (visibility === 'private' && isAdmin)) {
    return { testId, visibility };
  }
  return undefined;
}

/** Use only the grant for the same resolved route before reading report data. */
export function getResultAccess({
  locals,
  params,
}: Pick<APIContext, 'locals' | 'params'>): ResultAccess | undefined {
  const access = locals.resultAccess;
  if (!access || access.testId !== params.testId) return undefined;
  if (access.visibility === 'private' && !locals.isAdmin) return undefined;
  return access;
}

export function resultNotAvailable(): Response {
  return new Response('Result not available', {
    status: 404,
    headers: { 'Cache-Control': 'no-store' },
  });
}
