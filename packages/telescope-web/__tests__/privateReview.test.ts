import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import type { APIContext } from 'astro';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const bindings = vi.hoisted(() => ({
  ENABLE_AI_RATING: 'true',
  TELESCOPE_ADMIN_TOKEN: 'test-admin',
  TELESCOPE_DB: { prepare: vi.fn() },
  RESULTS_BUCKET: { get: vi.fn() },
  AI: { run: vi.fn() },
}));
vi.mock('cloudflare:workers', () => ({ env: bindings }));

import {
  maintainStoredResults,
  reviewStoredResult,
} from '@/lib/storage/resultStore';
import { POST as approveReview } from '@/pages/api/tests/[testId]/review';

const privateId = '2026_11_16_12_00_00_01234567-89ab-4def-8123-456789abcdef';
const publicId = '2026_11_16_12_00_00_01234567-89ab-4def-8123-456789abcdee';
const target = 'https://fixture.example/private-navigation';

describe('stored capture AI review', () => {
  let database: DatabaseSync;
  const waitUntil = vi.fn();

  function context(headers: HeadersInit): APIContext {
    return {
      params: { testId: privateId },
      request: new Request(
        `https://telescope.example/api/tests/${privateId}/review`,
        {
          method: 'POST',
          headers,
        },
      ),
      locals: {
        isAdmin: true,
        resultAccess: { testId: privateId, visibility: 'private' },
        cfContext: { waitUntil },
      },
    } as unknown as APIContext;
  }

  function result(testId: string) {
    return database
      .prepare(
        'SELECT content_rating, private_review_approved_at FROM tests WHERE test_id = ?',
      )
      .get(testId);
  }

  beforeEach(() => {
    vi.resetAllMocks();
    database = new DatabaseSync(':memory:');
    const migrations = new URL('../migrations/', import.meta.url);
    for (const name of readdirSync(migrations)
      .filter(name => name.endsWith('.sql'))
      .sort()) {
      database.exec(readFileSync(new URL(name, migrations), 'utf8'));
    }
    function prepare(sql: string, values: SQLInputValue[] = []) {
      const statement = database.prepare(sql);
      return {
        bind: (...values: SQLInputValue[]) => prepare(sql, values),
        first: async () => statement.get(...values) ?? null,
        all: async () => ({ results: statement.all(...values) }),
        run: async () => ({
          meta: { changes: Number(statement.run(...values).changes) },
        }),
      };
    }
    bindings.TELESCOPE_DB.prepare.mockImplementation(prepare);
    const insert = database.prepare(`INSERT INTO tests
      (test_id, zip_key, source, url, test_date, browser, visibility, updated_at)
      VALUES (?, ?, 'upload', ?, 0, 'chromium', ?, 0)`);
    insert.run(privateId, privateId, target, 'private');
    insert.run(publicId, publicId, target, 'public');
    bindings.RESULTS_BUCKET.get.mockImplementation(async (key: string) => {
      if (key.endsWith('/metrics.json')) {
        return new Response(
          JSON.stringify({
            navigationTiming: { name: target },
            largestContentfulPaint: [{ element: { content: 'Captured text' } }],
          }),
        );
      }
      return key.endsWith('/screenshot.png')
        ? new Response('synthetic image bytes')
        : null;
    });
    bindings.AI.run
      .mockResolvedValueOnce({ response: { safe: true } })
      .mockResolvedValueOnce({ response: 'SAFE' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    database.close();
  });

  it('skips an unapproved private capture in direct and scheduled review', async () => {
    await reviewStoredResult(privateId);
    expect(bindings.RESULTS_BUCKET.get).not.toHaveBeenCalled();
    expect(bindings.AI.run).not.toHaveBeenCalled();

    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await maintainStoredResults();
    expect(fetch).not.toHaveBeenCalled();
    expect(
      bindings.RESULTS_BUCKET.get.mock.calls.every(([key]) =>
        key.startsWith(publicId),
      ),
    ).toBe(true);
    expect(bindings.AI.run).toHaveBeenCalledTimes(2);
    expect(bindings.AI.run.mock.calls[0][1].messages).toEqual([
      { role: 'user', content: 'Captured text' },
    ]);
    expect(result(publicId)?.content_rating).toBe('safe');
    expect(result(privateId)?.content_rating).toBe('unknown');
  });

  it('requires authenticated same-origin approval and schedules the exact private capture once', async () => {
    expect((await approveReview(context({}))).status).toBe(401);
    expect(
      (
        await approveReview(
          context({
            Authorization: 'Bearer test-admin',
            Origin: 'https://another.example',
          }),
        )
      ).status,
    ).toBe(403);
    expect(result(privateId)?.private_review_approved_at).toBeNull();
    expect(waitUntil).not.toHaveBeenCalled();

    const response = await approveReview(
      context({ Authorization: 'Bearer test-admin' }),
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('Location')).toBe(`/results/${privateId}`);
    await waitUntil.mock.calls[0][0];
    expect(result(privateId)?.private_review_approved_at).toEqual(
      expect.any(Number),
    );
    expect(result(privateId)?.content_rating).toBe('safe');
    expect(result(publicId)?.private_review_approved_at).toBeNull();
    await approveReview(context({ Authorization: 'Bearer test-admin' }));
    expect(waitUntil).toHaveBeenCalledOnce();
  });

  it('leaves a capture pending when text review fails instead of accepting the screenshot alone', async () => {
    bindings.AI.run
      .mockReset()
      .mockRejectedValue(new Error('text review unavailable'));
    await reviewStoredResult(publicId);
    expect(bindings.AI.run).toHaveBeenCalledOnce();
    expect(result(publicId)?.content_rating).toBe('unknown');
  });
});
