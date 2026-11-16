/**
 * Market news from RSS/Atom feeds that publishers and exchanges provide for syndication.
 * Only headline, source, publish time and the original link are kept (plus a short subject line
 * for exchange announcements). Article bodies are never fetched or stored — readers follow the
 * link to the publisher. Feeds are configurable (MARKET_NEWS_FEEDS) and can be disabled entirely.
 */
import { createHash } from 'node:crypto';
import type { NewsCategory } from '@ct/shared';

export interface NewsFeed {
  key: string;
  /** Attribution shown next to every headline. */
  source: string;
  url: string;
  categories: NewsCategory[];
  official?: boolean;
  /** Exchange announcement feeds: the item title is the company name. */
  companyTitle?: boolean;
  maxItems?: number;
}

/** Default feeds: official exchange/regulator feeds + publisher RSS feeds offered for syndication. */
export const DEFAULT_NEWS_FEEDS: NewsFeed[] = [
  { key: 'nse-announcements', source: 'NSE · Corporate announcements', url: 'https://nsearchives.nseindia.com/content/RSS/Online_announcements.xml', categories: ['CORPORATE'], official: true, companyTitle: true, maxItems: 80 },
  { key: 'nse-results', source: 'NSE · Financial results', url: 'https://nsearchives.nseindia.com/content/RSS/Financial_Results.xml', categories: ['EARNINGS', 'CORPORATE'], official: true, companyTitle: true },
  { key: 'nse-board-meetings', source: 'NSE · Board meetings', url: 'https://nsearchives.nseindia.com/content/RSS/Board_Meetings.xml', categories: ['CORPORATE'], official: true, companyTitle: true },
  { key: 'rbi-press', source: 'RBI · Press releases', url: 'https://www.rbi.org.in/pressreleases_rss.xml', categories: ['RBI', 'ECONOMY'], official: true },
  { key: 'bse-notices', source: 'BSE · Notices', url: 'https://www.bseindia.com/data/xml/notices.xml', categories: ['MARKET'], official: true },
  { key: 'et-markets', source: 'The Economic Times · Markets', url: 'https://economictimes.indiatimes.com/markets/rssfeeds/1977021501.cms', categories: ['MARKET'] },
  { key: 'et-ipo', source: 'The Economic Times · IPOs', url: 'https://economictimes.indiatimes.com/markets/ipos/fpos/rssfeeds/14655708.cms', categories: ['IPO'] },
  { key: 'et-economy', source: 'The Economic Times · Economy', url: 'https://economictimes.indiatimes.com/news/economy/rssfeeds/1373380680.cms', categories: ['ECONOMY'] },
  { key: 'mint-markets', source: 'Mint · Markets', url: 'https://www.livemint.com/rss/markets', categories: ['MARKET'] },
  { key: 'bs-markets', source: 'Business Standard · Markets', url: 'https://www.business-standard.com/rss/markets-106.rss', categories: ['MARKET'] },
];

export interface ParsedNewsItem {
  hash: string;
  url: string;
  title: string;
  summary: string | null;
  publishedAt: Date;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—', hellip: '…' };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1]?.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

export function stripHtml(s: string): string {
  return decodeEntities(s.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function tag(block: string, name: string): string | null {
  const re = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i');
  const m = re.exec(block);
  if (!m) return null;
  let v = m[1]!.trim();
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(v);
  if (cdata) v = cdata[1]!;
  else v = decodeEntities(v);
  return v.trim();
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** RFC 822 / ISO 8601, plus NSE's "16-Nov-2026 13:47:42" (IST, no zone). */
export function parseFeedDate(s: string | null): Date | null {
  if (!s) return null;
  const nse = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s.trim());
  if (nse) {
    const mon = MONTHS.indexOf(nse[2]!.toLowerCase());
    if (mon < 0) return null;
    return new Date(Date.UTC(+nse[3]!, mon, +nse[1]!, +(nse[4] ?? 0), +(nse[5] ?? 0), +(nse[6] ?? 0)) - 330 * 60_000);
  }
  const t = Date.parse(s.trim());
  return Number.isFinite(t) ? new Date(t) : null;
}

/**
 * @param opts.timeInIdentity include the publish time in the dedupe hash — needed for exchange feeds,
 *   which reuse one URL for many filings; publisher items are identified by URL + headline only.
 */
export function parseFeed(xml: string, now: Date = new Date(), opts: { timeInIdentity?: boolean } = {}): ParsedNewsItem[] {
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) ?? xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) ?? [];
  const out: ParsedNewsItem[] = [];
  for (const b of blocks) {
    const rawTitle = tag(b, 'title');
    let url = tag(b, 'link');
    if (!url) url = /<link[^>]*href="([^"]+)"/i.exec(b)?.[1] ?? null;
    if (!url) url = tag(b, 'guid');
    if (!rawTitle || !url || !/^https?:\/\//i.test(url.trim())) continue;
    const title = stripHtml(rawTitle).slice(0, 300);
    const desc = tag(b, 'description') ?? tag(b, 'summary');
    const published = parseFeedDate(tag(b, 'pubDate') ?? tag(b, 'dc:date') ?? tag(b, 'published') ?? tag(b, 'updated'));
    // Future-dated or undated items are clamped to "now" so they cannot pin the top of the list.
    const publishedAt = !published || published.getTime() > now.getTime() + 5 * 60_000 ? now : published;
    const cleanUrl = url.trim();
    out.push({
      hash: createHash('sha256')
        .update(opts.timeInIdentity ? `${cleanUrl}|${title}|${published?.toISOString() ?? ''}` : `${cleanUrl}|${title}`)
        .digest('hex')
        .slice(0, 40),
      url: cleanUrl,
      title,
      summary: desc ? stripHtml(desc).slice(0, 240) || null : null,
      publishedAt,
    });
  }
  return out;
}

/** "…|SUBJECT: Outcome of Board Meeting" → "Outcome of Board Meeting". */
export function exchangeSubject(summary: string | null): string | null {
  if (!summary) return null;
  const subject = /SUBJECT\s*:\s*(.+)$/i.exec(summary);
  if (subject) return subject[1]!.trim().slice(0, 200) || null;
  const period = /PERIOD ENDED\s*:\s*([^|]+)/i.exec(summary);
  if (period) {
    const cons = /CONSOLIDATED\s*:\s*(Consolidated|Non-Consolidated)/i.exec(summary)?.[1];
    return `Financial results, period ended ${period[1]!.trim()}${cons ? ` (${cons.toLowerCase()})` : ''}`;
  }
  return summary
    .split('|')
    .map((p) => p.trim())
    .filter(Boolean)
    .join(', ')
    .slice(0, 200) || null;
}

export interface CompanyMatcher {
  byName: Map<string, string>;
  names: Array<[RegExp, string]>;
  symbols: Set<string>;
}

const normName = (s: string) =>
  s
    .toLowerCase()
    .replace(/\b(limited|ltd|ltd\.|corporation|corp|company|co|india|the)\b\.?/g, ' ')
    .replace(/[^a-z0-9&]+/g, ' ')
    .trim();

/** Build a conservative headline → symbol matcher from the reference company list. */
export function buildCompanyMatcher(companies: Array<{ symbol: string; name: string }>): CompanyMatcher {
  const byName = new Map<string, string>();
  const names: Array<[RegExp, string]> = [];
  for (const c of companies) {
    const n = normName(c.name);
    if (!n) continue;
    byName.set(n, c.symbol);
    if (n.length >= 6) names.push([new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+')}\\b`, 'i'), c.symbol]);
  }
  return { byName, names, symbols: new Set(companies.map((c) => c.symbol)) };
}

export function matchSymbols(title: string, m: CompanyMatcher, companyTitle = false): string[] {
  const found = new Set<string>();
  if (companyTitle) {
    // Exchange filings name exactly one company — don't also match substrings ("ITC Hotels" ≠ ITC).
    const s = m.byName.get(normName(title));
    if (s) return [s];
  }
  for (const [re, sym] of m.names) if (re.test(title)) found.add(sym);
  for (const w of title.match(/\b[A-Z][A-Z0-9&]{2,}\b/g) ?? []) if (m.symbols.has(w)) found.add(w);
  return [...found].slice(0, 5);
}

/** Extra categories inferred from the headline (in addition to the feed's own categories). */
export function inferCategories(title: string, summary: string | null, base: NewsCategory[], hasSymbols: boolean): NewsCategory[] {
  const t = `${title} ${summary ?? ''}`;
  const c = new Set<NewsCategory>(base);
  if (/\b(nifty|sensex|bank\s*nifty|finnifty)\b/i.test(t)) c.add('INDEX');
  if (/\b(q[1-4]\s*(fy)?\d*|results?|earnings|net profit|revenue|ebitda)\b/i.test(t)) c.add('EARNINGS');
  if (/\bipo\b|\blisting\b|\bgmp\b/i.test(t)) c.add('IPO');
  if (/\brbi\b|repo rate|monetary policy|reserve bank/i.test(t)) c.add('RBI');
  if (/\b(gdp|inflation|cpi|wpi|fiscal|iip|pmi|gst collection)\b/i.test(t)) c.add('ECONOMY');
  if (hasSymbols) c.add('COMPANY');
  return [...c];
}
