import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { NEWS_CATEGORIES, type NewsCategory } from '@ct/shared';
import { api } from '../../lib/api';
import { useDebounced, useResource } from '../../lib/hooks';
import { fmtDateTime } from '../../lib/format';
import { Badge, Callout, ErrorBanner, Input, Loading, PageHeader, Pager, Panel, Select } from '../../components/ui';
import { Stamp } from '../../components/market/MarketUI';
import { Link } from 'react-router-dom';

export const NEWS_LABEL: Record<NewsCategory, string> = {
  MARKET: 'Market',
  INDEX: 'NIFTY / SENSEX',
  COMPANY: 'Company',
  CORPORATE: 'Corporate announcements',
  EARNINGS: 'Earnings',
  ECONOMY: 'Economy',
  RBI: 'RBI',
  IPO: 'IPO',
};

interface NewsDto {
  id: string;
  title: string;
  url: string;
  source: string;
  feedKey: string;
  publishedAt: string;
  fetchedAt: string;
  categories: NewsCategory[];
  symbols: string[];
}
interface NewsMeta {
  page: number;
  pageSize: number;
  total: number;
  sources: Array<{ key: string; source: string; count: number }>;
  lastNewsAt: string | null;
  enabled: boolean;
  notice: string;
}

export function MarketNewsPage() {
  const [sp, setSp] = useSearchParams();
  const category = sp.get('category') ?? '';
  const source = sp.get('source') ?? '';
  const symbol = sp.get('symbol') ?? '';
  const page = Number(sp.get('page') ?? 1);
  const [q, setQ] = useState('');
  const dq = useDebounced(q, 300);
  const set = (k: string, v: string) => {
    const n = new URLSearchParams(sp);
    if (v) n.set(k, v);
    else n.delete(k);
    if (k !== 'page') n.delete('page');
    setSp(n, { replace: true });
  };
  const r = useResource(() => api.list<NewsDto>('/market/news', { category: category || undefined, source: source || undefined, symbol: symbol || undefined, q: dq || undefined, page, pageSize: 40 }) as unknown as Promise<{ data: NewsDto[]; meta: NewsMeta }>, [category, source, symbol, dq, page], { intervalMs: 120_000 });
  const meta = r.data?.meta;
  return (
    <>
      <PageHeader title="Market News" subtitle="Headlines from publisher and exchange RSS feeds. Each item links to the original source; article text is not copied." actions={<Stamp at={meta?.lastNewsAt} label="Feeds last checked" />} />
      {meta && !meta.enabled && <Callout tone="info" className="mb-3">News collection is disabled on the server (MARKET_NEWS_ENABLED=false). Existing headlines are still shown.</Callout>}
      <div className="mb-3 flex flex-wrap gap-1.5">
        <CatChip active={!category} onClick={() => set('category', '')}>
          All
        </CatChip>
        {NEWS_CATEGORIES.map((c) => (
          <CatChip key={c} active={category === c} onClick={() => set('category', c)}>
            {NEWS_LABEL[c]}
          </CatChip>
        ))}
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Input className="w-64" placeholder="Search headlines…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search headlines" />
        <Select className="w-56" value={source} onChange={(e) => set('source', e.target.value)} aria-label="Source">
          <option value="">All sources</option>
          {(meta?.sources ?? []).map((s) => (
            <option key={s.key} value={s.key}>
              {s.source} ({s.count})
            </option>
          ))}
        </Select>
        {symbol && (
          <Badge tone="violet">
            {symbol}{' '}
            <button type="button" className="ml-1" aria-label="Clear symbol filter" onClick={() => set('symbol', '')}>
              ✕
            </button>
          </Badge>
        )}
        <span className="ml-auto text-xs text-slate-500">{meta ? `${meta.total} headlines` : ''}</span>
      </div>
      <ErrorBanner error={r.error} className="mb-3" />
      <Panel bodyClass="p-0">
        {r.loading && !r.data ? (
          <Loading />
        ) : (r.data?.data ?? []).length === 0 ? (
          <div className="py-10 text-center text-sm text-slate-500">No headlines match. The news collector runs inside the market-data worker every few minutes.</div>
        ) : (
          <ul className="divide-y divide-ink-800">
            {r.data!.data.map((n) => (
              <li key={n.id} className="px-4 py-3 hover:bg-ink-800/40">
                <a href={n.url} target="_blank" rel="noopener noreferrer nofollow" className="text-sm font-medium text-slate-100 hover:underline">
                  {n.title}
                </a>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
                  <span className="text-slate-400">{n.source}</span>
                  <span>·</span>
                  <time dateTime={n.publishedAt}>{fmtDateTime(n.publishedAt)}</time>
                  {n.categories.map((c) => (
                    <Badge key={c} tone="slate" className="!py-0 !text-[10px]">
                      {NEWS_LABEL[c]}
                    </Badge>
                  ))}
                  {n.symbols.slice(0, 4).map((s) => (
                    <Link key={s} to={`/market/stocks/${s}`}>
                      <Badge tone="violet" className="!py-0 !text-[10px]">
                        {s}
                      </Badge>
                    </Link>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Panel>
      {meta && meta.total > 40 && (
        <div className="mt-3">
          <Pager page={page} pageSize={40} total={meta.total} onPage={(p) => set('page', String(p))} />
        </div>
      )}
      {meta && <p className="mt-3 text-[11px] text-slate-500">{meta.notice}</p>}
    </>
  );
}

function CatChip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} className={`rounded-full border px-3 py-1 text-xs ${active ? 'border-emerald-500/60 bg-emerald-500/10 text-emerald-200' : 'border-ink-600 text-slate-400 hover:text-white'}`}>
      {children}
    </button>
  );
}
