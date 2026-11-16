/** Instrument universe refresh (public instrument master → market_instruments). */
import { Prisma, type Db } from '@ct/database';
import { downloadAngelUniverse, type InstrumentRow } from '@ct/market-data';

export type UniverseLoader = () => Promise<{ instruments: InstrumentRow[]; indexTokenMismatches: string[] }>;

export async function upsertInstruments(db: Db, rows: InstrumentRow[]): Promise<void> {
  for (let i = 0; i < rows.length; i += 500) {
    const values = rows.slice(i, i + 500).map(
      (r) => Prisma.sql`(${r.exchange}, ${r.token}, ${r.symbol}, ${r.tradingSymbol}, ${r.name}, ${r.kind}::"MarketInstrumentKind", ${r.isin}, ${r.sector}, ${r.indices}::text[], ${r.indexKey}, now())`,
    );
    await db.$executeRaw`
      INSERT INTO market_instruments (exchange, token, symbol, trading_symbol, name, kind, isin, sector, indices, index_key, updated_at)
      VALUES ${Prisma.join(values)}
      ON CONFLICT (exchange, token) DO UPDATE SET symbol = EXCLUDED.symbol, trading_symbol = EXCLUDED.trading_symbol, name = EXCLUDED.name,
        kind = EXCLUDED.kind, isin = EXCLUDED.isin, sector = EXCLUDED.sector, indices = EXCLUDED.indices, index_key = EXCLUDED.index_key, updated_at = now()`;
  }
}

export async function refreshUniverse(db: Db, loader: UniverseLoader = () => downloadAngelUniverse()): Promise<{ stocks: number; indices: number; removed: number; mismatches: string[] }> {
  const started = new Date(Date.now() - 1000);
  const { instruments, indexTokenMismatches } = await loader();
  const stocks = instruments.filter((i) => i.kind === 'STOCK').length;
  if (stocks < 100) throw new Error(`Instrument master looks incomplete (${stocks} stocks); keeping the previous universe`);
  await upsertInstruments(db, instruments);
  // Drop instruments that disappeared from the master (delisted / series changed).
  const removed = await db.marketInstrument.deleteMany({ where: { updatedAt: { lt: started } } });
  return { stocks, indices: instruments.length - stocks, removed: removed.count, mismatches: indexTokenMismatches };
}

export async function universeAgeHours(db: Db): Promise<number> {
  const r = await db.marketInstrument.aggregate({ _max: { updatedAt: true }, _count: true });
  if (!r._count || !r._max.updatedAt) return Infinity;
  return (Date.now() - r._max.updatedAt.getTime()) / 3_600_000;
}
