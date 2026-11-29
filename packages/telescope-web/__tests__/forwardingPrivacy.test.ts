import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import type { APIContext } from 'astro';
import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  prisma: {} as Record<string, unknown>,
}));
vi.mock('cloudflare:workers', () => ({ env: fixture.env }));
vi.mock('@/lib/prisma/client', () => ({
  getPrismaClient: () => fixture.prisma,
}));

import { forwardingEnabled } from '@/lib/forwarding/config';
import {
  cleanupForwarding,
  controlForwarding,
  listForwarding,
  processForwarding,
  reserveForwardingArchive,
} from '@/lib/forwarding/service';
import { ingestResultArchive, sha256 } from '@/lib/storage/resultStore';
import { ContentRating, TestSource } from '@/lib/types/tests';

const destination = 'https://receiver.example/api/upload';
const request = new Request('https://telescope.example/api/upload');
const context = { request, locals: { isAdmin: true } } as APIContext;
const file = zipSync({
  'config.json': strToU8(
    JSON.stringify({
      url: 'https://fixture.example/',
      date: '2026-11-16T12:00:00.000Z',
      options: { url: 'https://fixture.example/' },
      browserConfig: { engine: 'chromium' },
    }),
  ),
});
const metadata = { source: TestSource.UPLOAD };

function d1(database: DatabaseSync) {
  function prepare(sql: string, parameters: SQLInputValue[] = []) {
    return {
      bind: (...values: SQLInputValue[]) => prepare(sql, values),
      first: async () => database.prepare(sql).get(...parameters) ?? null,
      all: async () => ({ results: database.prepare(sql).all(...parameters) }),
      run: async () => ({
        meta: {
          changes: Number(database.prepare(sql).run(...parameters).changes),
        },
      }),
    };
  }
  return {
    prepare,
    batch: async (queries: ReturnType<typeof prepare>[]) =>
      Promise.all(queries.map(query => query.all())),
  };
}

describe('hosted ZIP forwarding privacy and retention', () => {
  let database: DatabaseSync;
  let files: Map<string, Uint8Array>;
  let reserve: ReturnType<typeof reserveOriginal>;
  const fetch = vi.fn(async () => new Response(null, { status: 204 }));
  const put = vi.fn(async (key: string, bytes: Uint8Array) => {
    files.set(key, bytes);
  });
  const remove = vi.fn(async (key: string) => {
    files.delete(key);
  });
  function getArchive(key: string) {
    const bytes = files.get(key);
    return bytes
      ? {
          size: bytes.length,
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            },
          }),
        }
      : null;
  }
  const get = vi.fn(async (key: string) => getArchive(key));

  function reserveOriginal() {
    return vi.fn<
      NonNullable<Parameters<typeof ingestResultArchive>[2]['reserveOriginal']>
    >(
      async (result, size, token) =>
        (await reserveForwardingArchive(context, result, size, token, metadata))
          ?.archiveKey,
    );
  }

  function countOriginals() {
    return [...files.keys()].filter(key => key.startsWith('_private/uploads/'))
      .length;
  }

  beforeEach(() => {
    database = new DatabaseSync(':memory:');
    const migrations = new URL('../migrations/', import.meta.url);
    for (const name of readdirSync(migrations)
      .filter(name => name.endsWith('.sql'))
      .sort()) {
      database.exec(readFileSync(new URL(name, migrations), 'utf8'));
    }
    files = new Map();
    reserve = reserveOriginal();
    fetch.mockClear();
    put.mockClear();
    remove.mockClear();
    get.mockClear();
    vi.stubGlobal('fetch', fetch);
    Object.assign(fixture.prisma, {
      $executeRaw: async (
        parts: TemplateStringsArray,
        ...params: SQLInputValue[]
      ) => Number(database.prepare(parts.join('?')).run(...params).changes),
      $queryRaw: async (
        parts: TemplateStringsArray,
        ...params: SQLInputValue[]
      ) => database.prepare(parts.join('?')).all(...params),
    });
    Object.assign(fixture.env, {
      UPLOAD_FORWARD_ENABLED: 'true',
      UPLOAD_FORWARD_URL: destination,
      UPLOAD_FORWARD_MAX_SPOOL_BYTES: '1048576',
      TELESCOPE_INSTANCE_ID: 'hosted-test',
      TELESCOPE_DB: d1(database),
      RESULTS_BUCKET: {
        put,
        async head(key: string) {
          const bytes = files.get(key);
          return bytes ? { size: bytes.length } : null;
        },
        get,
        delete: remove,
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    database.close();
  });

  it.each([undefined, '', 'false', '1', 'TRUE'])(
    'requires an exact forwarding opt-in with a flag of %s',
    flag => {
      expect(
        forwardingEnabled({
          UPLOAD_FORWARD_URL: destination,
          UPLOAD_FORWARD_ENABLED: flag,
        }),
      ).toBe(false);
      expect(forwardingEnabled(fixture.env)).toBe(true);
    },
  );

  it('does not retain a private ZIP on first ingestion or a staged retry', async () => {
    put.mockRejectedValueOnce(new Error('Transient R2 storage error'));
    await expect(
      ingestResultArchive(context, file, {
        metadata,
        visibility: 'private',
        reserveOriginal: reserve,
      }),
    ).rejects.toThrow('Transient R2 storage error');
    const result = await ingestResultArchive(context, file, {
      metadata,
      visibility: 'public',
      reserveOriginal: reserve,
    });
    expect(
      database
        .prepare('SELECT visibility FROM tests WHERE test_id = ?')
        .get(result.testId)?.visibility,
    ).toBe('private');
    expect(reserve).not.toHaveBeenCalled();
    expect(countOriginals()).toBe(0);
    expect(await listForwarding()).toEqual([]);
  });

  it('rejects a stale archive reservation and a spool rejection leaves no original ZIP', async () => {
    fixture.env.UPLOAD_FORWARD_MAX_SPOOL_BYTES = '1';
    await expect(
      ingestResultArchive(context, file, {
        metadata,
        visibility: 'public',
        reserveOriginal: reserve,
      }),
    ).rejects.toThrow('retained forwarding spool is full');
    const row = database.prepare('SELECT test_id FROM tests').get();
    expect(
      await reserveForwardingArchive(
        context,
        {
          testId: String(row?.test_id),
          zipKey: await sha256(file),
          contentRating: ContentRating.SAFE,
        },
        file.byteLength,
        'stale-token',
        metadata,
      ),
    ).toBeNull();
    expect(countOriginals()).toBe(0);
    expect(await listForwarding()).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('retries a published public result using its reserved ZIP', async () => {
    const result = await ingestResultArchive(context, file, {
      metadata,
      reserveOriginal: reserve,
    });
    const [delivery] = await listForwarding();
    expect(files.get(result.originalZipKey!)).toEqual(file);
    delete fixture.env.UPLOAD_FORWARD_ENABLED;
    expect((await processForwarding()).claimed).toBe(0);
    expect((await listForwarding())[0].state).toBe('paused');
    expect(fetch).not.toHaveBeenCalled();
    fixture.env.UPLOAD_FORWARD_ENABLED = 'true';
    await controlForwarding(delivery.deliveryId, 'resume');
    expect((await processForwarding()).accepted).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(countOriginals()).toBe(0);
  });

  it('reuses the durable reservation after original storage fails', async () => {
    put.mockImplementationOnce(async (key, bytes) => {
      files.set(key, bytes);
    });
    put.mockRejectedValueOnce(new Error('Original ZIP storage failed'));
    await expect(
      ingestResultArchive(context, file, {
        metadata,
        reserveOriginal: reserve,
      }),
    ).rejects.toThrow('Original ZIP storage failed');
    const [delivery] = await listForwarding();
    expect(countOriginals()).toBe(0);
    expect((await processForwarding()).claimed).toBe(0);
    await ingestResultArchive(context, file, {
      metadata,
      reserveOriginal: reserve,
    });
    expect((await listForwarding()).map(row => row.deliveryId)).toEqual([
      delivery.deliveryId,
    ]);
    expect((await processForwarding()).accepted).toBe(1);
  });

  it('blocks previous-version delivery records for private results and rejects operator retry', async () => {
    const result = await ingestResultArchive(context, file, {
      metadata,
      reserveOriginal: reserve,
    });
    const [delivery] = await listForwarding();
    database
      .prepare("UPDATE tests SET visibility = 'private' WHERE test_id = ?")
      .run(result.testId);
    await expect(
      controlForwarding(delivery.deliveryId, 'retry'),
    ).rejects.toThrow('not eligible');
    expect((await processForwarding()).claimed).toBe(0);
    expect((await listForwarding())[0].state).toBe('blocked');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rechecks visibility when the persisted result changes during delivery preparation', async () => {
    const result = await ingestResultArchive(context, file, {
      metadata,
      reserveOriginal: reserve,
    });
    get.mockImplementationOnce(async key => {
      database
        .prepare("UPDATE tests SET visibility = 'private' WHERE test_id = ?")
        .run(result.testId);
      return getArchive(key);
    });
    expect((await processForwarding()).accepted).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps a failed R2 delete on the ledger and fences manual retry during cleanup', async () => {
    const result = await ingestResultArchive(context, file, {
      metadata,
      reserveOriginal: reserve,
    });
    const [delivery] = await listForwarding();
    await controlForwarding(delivery.deliveryId, 'cancel');
    database
      .prepare(
        'UPDATE upload_forward_deliveries SET terminal_at = 0 WHERE delivery_id = ?',
      )
      .run(delivery.deliveryId);
    remove.mockRejectedValueOnce(new Error('Temporary R2 failure'));
    await expect(cleanupForwarding()).rejects.toThrow('Temporary R2 failure');
    expect(files.has(result.originalZipKey!)).toBe(true);
    await expect(
      controlForwarding(delivery.deliveryId, 'retry'),
    ).rejects.toThrow('no longer retained');
    await expect(
      controlForwarding(delivery.deliveryId, 'pause'),
    ).rejects.toThrow('no longer eligible');
    await cleanupForwarding();
    expect(countOriginals()).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });
});
