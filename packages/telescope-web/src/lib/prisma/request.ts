import { PrismaD1 } from '@prisma/adapter-d1';

import { PrismaClient } from '@/generated/prisma/client';

/** Keep the D1 adapter and its I/O bound to one request. */
export function createRequestPrisma(database: D1Database): PrismaClient {
  return new PrismaClient({ adapter: new PrismaD1(database) });
}
