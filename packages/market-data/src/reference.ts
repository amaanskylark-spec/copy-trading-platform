/**
 * Static reference data (company names, NSE industry classification, ISIN, index memberships)
 * generated from the official NSE Indices constituent lists — refreshed with
 * `node scripts/refresh-market-reference.mjs`. Contains no prices.
 */
import { REFERENCE_AS_OF, REFERENCE_COMPANIES, REFERENCE_MEMBERSHIPS, REFERENCE_SOURCE } from './reference-data.generated.js';

export { REFERENCE_AS_OF, REFERENCE_SOURCE };

export interface ReferenceCompany {
  symbol: string;
  name: string;
  industry: string;
  isin: string;
  indices: string[];
}

let cache: Map<string, ReferenceCompany> | null = null;

export function referenceCompanies(): Map<string, ReferenceCompany> {
  if (cache) return cache;
  const m = new Map<string, ReferenceCompany>();
  for (const [symbol, [name, industry, isin]] of Object.entries(REFERENCE_COMPANIES)) m.set(symbol, { symbol, name, industry, isin, indices: [] });
  for (const [idx, symbols] of Object.entries(REFERENCE_MEMBERSHIPS)) for (const s of symbols) m.get(s)?.indices.push(idx);
  cache = m;
  return m;
}

export function indexConstituents(key: string): string[] {
  return REFERENCE_MEMBERSHIPS[key] ?? [];
}

export const REFERENCE_INDEX_KEYS = Object.keys(REFERENCE_MEMBERSHIPS);
