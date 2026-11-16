/**
 * RSS headline refresh. Stores headline, source attribution, time and link only (plus the subject
 * line of exchange announcements); old items are purged after the retention window.
 */
import axios from 'axios';
import type { Db } from '@ct/database';
import { buildCompanyMatcher, DEFAULT_NEWS_FEEDS, exchangeSubject, inferCategories, matchSymbols, parseFeed, referenceCompanies, type CompanyMatcher, type NewsFeed } from '@ct/market-data';

export type FeedFetcher = (url: string) => Promise<string>;

export const defaultFetcher: FeedFetcher = async (url) => {
  const r = await axios.get<string>(url, {
    timeout: 15_000,
    responseType: 'text',
    maxContentLength: 8 * 1024 * 1024,
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CopyDesk-RSS/1.0; personal feed reader)', Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.5' },
  });
  return String(r.data);
};

export function resolveFeeds(json: string | undefined): NewsFeed[] {
  if (!json?.trim()) return DEFAULT_NEWS_FEEDS;
  const arr = JSON.parse(json) as NewsFeed[];
  if (!Array.isArray(arr)) throw new Error('MARKET_NEWS_FEEDS must be a JSON array');
  return arr.filter((f) => f && typeof f.url === 'string' && /^https:\/\//.test(f.url) && f.key && f.source).map((f) => ({ ...f, categories: f.categories ?? ['MARKET'] }));
}

let matcher: CompanyMatcher | null = null;
const getMatcher = () => (matcher ??= buildCompanyMatcher([...referenceCompanies().values()].map((c) => ({ symbol: c.symbol, name: c.name }))));

export interface FeedResult {
  key: string;
  source: string;
  ok: boolean;
  items: number;
  inserted: number;
  error?: string;
  at: string;
}

export async function refreshNews(db: Db, feeds: NewsFeed[], opts: { fetcher?: FeedFetcher; retentionDays?: number; now?: Date } = {}): Promise<FeedResult[]> {
  const fetcher = opts.fetcher ?? defaultFetcher;
  const now = opts.now ?? new Date();
  const results: FeedResult[] = [];
  for (const feed of feeds) {
    try {
      const xml = await fetcher(feed.url);
      const items = parseFeed(xml, now, { timeInIdentity: !!feed.companyTitle }).slice(0, feed.maxItems ?? 50);
      const rows = items.map((it) => {
        const subject = feed.companyTitle ? exchangeSubject(it.summary) : null;
        const symbols = matchSymbols(it.title, getMatcher(), !!feed.companyTitle);
        return {
          hash: it.hash,
          url: it.url,
          title: subject ? `${it.title}: ${subject}`.slice(0, 300) : it.title,
          source: feed.source,
          feedKey: feed.key,
          summary: null,
          publishedAt: it.publishedAt,
          categories: inferCategories(it.title, subject, feed.categories, symbols.length > 0),
          symbols,
        };
      });
      const r = rows.length ? await db.marketNews.createMany({ data: rows, skipDuplicates: true }) : { count: 0 };
      results.push({ key: feed.key, source: feed.source, ok: true, items: rows.length, inserted: r.count, at: now.toISOString() });
    } catch (e) {
      results.push({ key: feed.key, source: feed.source, ok: false, items: 0, inserted: 0, error: (e as Error).message.slice(0, 160), at: now.toISOString() });
    }
  }
  await db.marketNews.deleteMany({ where: { publishedAt: { lt: new Date(now.getTime() - (opts.retentionDays ?? 7) * 86_400_000) } } });
  return results;
}
