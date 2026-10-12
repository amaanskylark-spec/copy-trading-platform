/**
 * DEV-ONLY demo seed. Creates one demo user and PAPER (simulated) broker accounts so the
 * UI can be explored without broker credentials. It deliberately does NOT create groups or
 * copy configurations — those are always user-created data.
 *
 *   pnpm db:seed:demo
 */
import bcrypt from 'bcrypt';
import { getPrisma, disconnectPrisma } from './index.js';

async function main() {
  if (process.env.NODE_ENV === 'production') throw new Error('Refusing to run demo seed in production');
  const prisma = getPrisma();
  const email = process.env.DEMO_EMAIL ?? 'demo@example.com';
  const password = process.env.DEMO_PASSWORD ?? 'DemoPass#2026';
  const user = await prisma.user.upsert({
    where: { email },
    update: {},
    create: { email, passwordHash: await bcrypt.hash(password, 12), displayName: 'Demo Trader', tradingControl: { create: {} } },
  });
  const accounts: Array<{ code: string; name: string; role: 'MASTER' | 'CHILD'; auto?: boolean }> = [
    { code: 'PMASTER01', name: 'Master (Paper)', role: 'MASTER' },
    { code: 'PCHILD01', name: 'Child A (Paper)', role: 'CHILD', auto: true },
    { code: 'PCHILD02', name: 'Child B (Paper)', role: 'CHILD', auto: true },
    { code: 'PCHILD03', name: 'Child C (Paper)', role: 'CHILD', auto: true },
    { code: 'PCHILD04', name: 'Child D (Paper)', role: 'CHILD' },
    { code: 'PCHILD05', name: 'Child E (Paper)', role: 'CHILD' },
  ];
  for (const a of accounts) {
    await prisma.brokerAccount.upsert({
      where: { userId_broker_clientCode: { userId: user.id, broker: 'PAPER', clientCode: a.code } },
      update: {},
      create: {
        userId: user.id, broker: 'PAPER', clientCode: a.code, displayName: a.name, accountRole: a.role,
        connectionStatus: 'CONNECTED', automationEligible: !!a.auto, lastSuccessfulSyncAt: new Date(),
      },
    });
  }
  console.log(`Demo user: ${email} / ${password}  (${accounts.length} paper accounts)`);
}

main().finally(() => disconnectPrisma());
