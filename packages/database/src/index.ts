import { PrismaClient, Prisma } from '@prisma/client';

export * from '@prisma/client';

let client: PrismaClient | undefined;

/** Process-wide Prisma client. Pass a URL to override (used by tests). */
export function getPrisma(url?: string): PrismaClient {
  if (!client) {
    client = new PrismaClient({
      datasources: url ? { db: { url } } : undefined,
      log: process.env.PRISMA_LOG === '1' ? ['query', 'warn', 'error'] : ['warn', 'error'],
    });
  }
  return client;
}

export async function disconnectPrisma(): Promise<void> {
  if (client) {
    await client.$disconnect();
    client = undefined;
  }
}

export type Tx = Prisma.TransactionClient;
export type Db = PrismaClient | Prisma.TransactionClient;
