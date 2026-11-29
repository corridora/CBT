import type { APIContext } from 'astro';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({
  query: vi.fn(),
  getArtifact: vi.fn(),
  listArtifacts: vi.fn(),
}));

vi.mock('cloudflare:workers', () => ({
  env: {
    ENABLE_AI_RATING: 'false',
    TELESCOPE_ADMIN_TOKEN: 'test-admin',
    RESULTS_BUCKET: { get: calls.getArtifact },
  },
}));
vi.mock('astro:middleware', () => ({
  defineMiddleware: vi.fn(handler => handler),
}));
vi.mock('@/lib/prisma/request', () => ({
  createRequestPrisma: () => ({ $queryRaw: calls.query }),
}));
vi.mock('@/lib/storage/resultStore', () => ({
  createResultStore: () => ({ list: calls.listArtifacts }),
}));

import { onRequest } from '@/middleware';
import { GET as getArtifact } from '@/pages/api/tests/[testId]/[...filename]';
import { GET as downloadZIP } from '@/pages/api/tests/[testId]/downloadZIP';
import { GET as getRating } from '@/pages/api/tests/[testId]/rating';

const testId = '2026_11_26_12_00_00_00000000-0000-4000-8000-000000000201';
const anotherId = '2026_11_26_12_00_00_00000000-0000-4000-8000-000000000202';

function reportContext(id: string, isAdmin = false): APIContext {
  const url = new URL(`/results/${id}`, 'https://telescope.example');
  return {
    params: { testId: id },
    routePattern: '/results/[testId]',
    url,
    request: new Request(url, {
      headers: isAdmin ? { Authorization: 'Bearer test-admin' } : {},
    }),
    locals: { isAdmin: false, prisma: null },
  } as APIContext;
}

beforeEach(() => vi.resetAllMocks());

describe('result access middleware', () => {
  it.each([
    { visibility: 'public', isAdmin: false },
    { visibility: 'public', isAdmin: true },
    { visibility: 'private', isAdmin: true },
  ])(
    'grants $visibility results for isAdmin=$isAdmin',
    async ({ visibility, isAdmin }) => {
      const context = reportContext(testId, isAdmin);
      calls.query.mockResolvedValue([
        { visibility, publication_state: 'committed' },
      ]);
      const next = vi.fn(async () => {
        expect(context.locals.resultAccess).toEqual({ testId, visibility });
        return new Response('result', {
          headers: { 'Cache-Control': 'public', Vary: 'Accept-Encoding' },
        });
      });

      const response = await onRequest(context, next);

      expect(response).toBeInstanceOf(Response);
      expect(next).toHaveBeenCalledOnce();
      expect(calls.query.mock.calls[0]?.[1]).toBe(testId);
      expect(response?.headers.get('Cache-Control')).toBe(
        isAdmin ? 'private, no-store' : 'public',
      );
      expect(response?.headers.get('Vary')).toBe(
        isAdmin ? 'Accept-Encoding, Cookie, Authorization' : 'Accept-Encoding',
      );
    },
  );

  it.each([
    { visibility: 'private', state: 'committed', isAdmin: false },
    { visibility: 'public', state: 'staging', isAdmin: true },
    { visibility: 'private', state: 'failed', isAdmin: true },
    { visibility: 'unknown', state: 'committed', isAdmin: true },
    { visibility: undefined, state: undefined, isAdmin: true },
  ])(
    'denies $visibility/$state when isAdmin=$isAdmin',
    async ({ visibility, state, isAdmin }) => {
      calls.query.mockResolvedValue(
        visibility ? [{ visibility, publication_state: state }] : [],
      );
      const next = vi.fn();

      const response = await onRequest(reportContext(testId, isAdmin), next);

      expect(response?.status).toBe(404);
      expect(response?.headers.get('Cache-Control')).toBe('no-store');
      expect(next).not.toHaveBeenCalled();
    },
  );

  it('validates result IDs before looking up access', async () => {
    const next = vi.fn();
    const response = await onRequest(reportContext('invalid-id'), next);

    expect(response?.status).toBe(404);
    expect(next).not.toHaveBeenCalled();
    expect(calls.query).not.toHaveBeenCalled();
  });
});

describe('result route data access', () => {
  it.each([getArtifact, downloadZIP, getRating])(
    'requires a grant for the selected result before reading data',
    async handler => {
      const context = reportContext(testId);
      context.params.filename = 'screenshot.png';

      expect((await handler(context)).status).toBe(404);
      context.locals.resultAccess = { testId: anotherId, visibility: 'public' };
      expect((await handler(context)).status).toBe(404);

      expect(calls.query).not.toHaveBeenCalled();
      expect(calls.getArtifact).not.toHaveBeenCalled();
      expect(calls.listArtifacts).not.toHaveBeenCalled();
    },
  );

  it('reads a rating only for the granted result and visibility', async () => {
    const context = reportContext(testId);
    calls.query
      .mockResolvedValueOnce([
        { visibility: 'public', publication_state: 'committed' },
      ])
      .mockResolvedValueOnce([{ content_rating: 'safe' }]);

    const response = await onRequest(context, async () => getRating(context));

    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ rating: 'safe' });
    expect(calls.query.mock.calls[1]?.slice(1)).toEqual([
      testId,
      'public',
      'public',
    ]);
  });
});
