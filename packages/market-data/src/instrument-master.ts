/**
 * Builds the market instrument universe from the provider's PUBLIC instrument master
 * (Angel One OpenAPIScripMaster.json — no authentication) merged with the reference data.
 * Only NSE cash equities (-EQ series) and the configured NSE/BSE indices are kept.
 */
import axios from 'axios';
import { INDICES } from '@ct/shared';
import { referenceCompanies } from './reference.js';

export const ANGEL_SCRIP_MASTER_URL = 'https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json';

export interface InstrumentRow {
  exchange: string;
  token: string;
  symbol: string;
  tradingSymbol: string;
  name: string;
  kind: 'STOCK' | 'INDEX';
  isin: string | null;
  sector: string | null;
  indices: string[];
  indexKey: string | null;
}

interface ScripRow {
  token: string;
  symbol: string;
  name: string;
  instrumenttype: string;
  exch_seg: string;
}

export function buildUniverse(rows: ScripRow[]): { instruments: InstrumentRow[]; indexTokenMismatches: string[] } {
  const ref = referenceCompanies();
  const out: InstrumentRow[] = [];
  const mismatches: string[] = [];
  for (const r of rows) {
    if (r.exch_seg === 'NSE' && r.symbol?.endsWith('-EQ') && !r.instrumenttype) {
      const symbol = r.symbol.slice(0, -3);
      const c = ref.get(symbol);
      out.push({ exchange: 'NSE', token: String(r.token), symbol, tradingSymbol: r.symbol, name: c?.name ?? r.name ?? symbol, kind: 'STOCK', isin: c?.isin ?? null, sector: c?.industry ?? null, indices: c?.indices ?? [], indexKey: null });
    }
  }
  const tokens = new Set(rows.filter((r) => r.instrumenttype === 'AMXIDX').map((r) => `${r.exch_seg}:${r.token}`));
  for (const i of INDICES) {
    if (rows.length && !tokens.has(`${i.exchange}:${i.token}`)) mismatches.push(i.key);
    out.push({ exchange: i.exchange, token: i.token, symbol: i.key, tradingSymbol: i.name, name: i.name, kind: 'INDEX', isin: null, sector: null, indices: [], indexKey: i.key });
  }
  return { instruments: out, indexTokenMismatches: mismatches };
}

export async function downloadAngelUniverse(timeoutMs = 120_000): Promise<{ instruments: InstrumentRow[]; indexTokenMismatches: string[] }> {
  const res = await axios.get<ScripRow[]>(ANGEL_SCRIP_MASTER_URL, { timeout: timeoutMs, responseType: 'json', maxContentLength: 200 * 1024 * 1024 });
  if (!Array.isArray(res.data) || res.data.length < 1000) throw new Error('Instrument master download returned an unexpected payload');
  return buildUniverse(res.data);
}
