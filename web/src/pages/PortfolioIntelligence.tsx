import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api.ts';
import { errorMessage } from '../lib/errors.ts';
import { chainLabel } from '../lib/labels.ts';
import { HIDDEN } from '../lib/settings.ts';
import { formatAmount, sparkPaths } from '../lib/portfolio.ts';
import {
  ageLabel, buildRows, confidenceLabel, filterRows, overviewOf, probeAmountUsd, routeCandidates, routeLabel, shortMint, sortRows,
} from '../lib/intelligence.ts';
import type { IntelRow, MarketInfo, Overview, RouteSlot, SortKey } from '../lib/intelligence.ts';
import { SPENDABILITY_CONFIG, dailyVolatility } from '../../../shared/src/spendability.ts';
import type { ComponentScore } from '../../../shared/src/spendability.ts';
import type { InventoryAsset } from '../../../shared/src/wallet-inventory.ts';
import { ChainIcon, Icon, Skeleton, TokenIcon } from '../components/Icon.tsx';
import { CoinGeckoCredit } from '../components/CoinGeckoCredit.tsx';
import { LineChart } from '../components/LineChart.tsx';
import type { IconName } from '../components/Icon.tsx';
import { useSettings } from '../settings/SettingsContext.tsx';

/** Held assets whose routes are checked automatically (largest first). The rest have a "Check route" button, so one page view never floods 1Click. */
const AUTO_ROUTE_CHECKS = 12;
const SPEND_CHOICES = [50, 100, 500, 1000];

const scoreTone = (s: number | null) => (s === null ? 'muted' : s >= 70 ? 'ok-text' : s >= 40 ? 'warn' : 'bad-text');
const COMPONENT_NAME: Record<ComponentScore['key'], string> = { route: 'SpendX route', conversion: 'Conversion cost', liquidity: 'Market liquidity', stability: 'Price stability', activity: 'Trading activity' };

interface Props {
  inventory: InventoryAsset[];
  market: Record<string, MarketInfo>;
  marketBusy: boolean;
  scanning: boolean;
  /** true when the 1Click catalog could not be loaded, so support is unknown rather than "unsupported" */
  catalogMissing: boolean;
  /** what the wallet scan could not cover (for example Token-2022 tokens), shown so the inventory is never passed off as complete */
  coverageNotes: string[];
  discoveryError: string | null;
  svmAddress: string | null;
}

export function PortfolioIntelligence(p: Props) {
  const { settings, money } = useSettings();
  const hide = settings.hideBalances;
  const shown = (usd: number | null) => (usd === null ? '–' : hide ? HIDDEN : money(usd));
  const [spendUsd, setSpendUsd] = useState<number>(SPENDABILITY_CONFIG.defaultSpendUsd);
  const [routes, setRoutes] = useState<Record<string, RouteSlot>>({});
  const [now, setNow] = useState(() => Date.now());
  const [network, setNetwork] = useState('all');
  const [tierFilter, setTierFilter] = useState<'all' | 'spendable' | 'attention' | 'unsupported'>('all');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortKey>('score');
  const [open, setOpen] = useState<string | null>(null);
  const inflight = useRef(new Set<string>());

  // A quote is only good for a couple of minutes: the clock ticks so expired ones are shown as expired.
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 15_000); return () => clearInterval(t); }, []);

  const rows = useMemo(
    () => buildRows({ inventory: p.inventory, market: p.market, marketLoading: p.marketBusy, routes, spendUsd, now }),
    [p.inventory, p.market, p.marketBusy, routes, spendUsd, now],
  );

  const checkRoute = useCallback(async (r: IntelRow) => {
    const key = r.asset.key;
    const amount = probeAmountUsd(r.valueUsd, spendUsd);
    if (!r.asset.catalogAssetId || !r.asset.address || amount === null || inflight.current.has(key)) return;
    inflight.current.add(key);
    setRoutes((s) => ({ ...s, [key]: { status: 'loading' } }));
    try {
      // A quote that never answers must not leave the score on "checking" for ever.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The route check timed out after 45 seconds')), 45_000); });
      const result = await Promise.race([api.intelRoute({ assetId: r.asset.catalogAssetId, payerAddress: r.asset.address, amountUsd: amount, solAddress: p.svmAddress ?? undefined }), timeout]).finally(() => clearTimeout(timer));
      setRoutes((s) => ({ ...s, [key]: { status: 'done', result, receivedAt: Date.now() } }));
    } catch (e) {
      setRoutes((s) => ({ ...s, [key]: { status: 'failed', message: errorMessage(e) } }));
    } finally {
      inflight.current.delete(key);
    }
  }, [spendUsd, p.svmAddress]);

  // Automatic route checks for the largest supported holdings, two at a time, once the wallet scan has finished.
  const candidates = useMemo(() => sortRows(routeCandidates(rows), 'value').slice(0, AUTO_ROUTE_CHECKS), [rows]);
  const candidateKey = candidates.map((c) => c.asset.key).join(',');
  useEffect(() => {
    if (p.scanning) return;
    const todo = candidates.filter((c) => !routes[c.asset.key]);
    if (todo.length === 0) return;
    let off = false; let i = 0;
    const worker = async () => { for (;;) { const r = todo[i++]; if (!r || off) return; await checkRoute(r); } };
    void Promise.all([worker(), worker()]);
    return () => { off = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.scanning, candidateKey, checkRoute]);

  const recheckAll = () => { setRoutes({}); };
  const changeSpend = (n: number) => { setSpendUsd(n); setRoutes({}); };

  const overview = useMemo(() => overviewOf(rows), [rows]);
  const slots = candidates.map((c) => routes[c.asset.key]);
  const checkedCount = slots.filter((x) => x && x.status !== 'loading').length;
  const failedSlots = slots.filter((x): x is { status: 'failed'; message: string } => !!x && x.status === 'failed');
  const networks = useMemo(() => [...new Set(rows.map((r) => r.asset.network))].sort(), [rows]);
  const base = useMemo(() => filterRows(rows, { network, support: 'all', query }), [rows, network, query]);
  const counts = useMemo(() => ({
    all: base.length,
    spendable: base.filter((r) => isSpendable(r)).length,
    attention: base.filter((r) => tierOf(r) === 'attention' || tierOf(r) === 'limited').length,
    unsupported: base.filter((r) => tierOf(r) === 'unsupported').length,
  }), [base]);
  const list = useMemo(() => sortRows(base.filter((r) => tierFilter === 'all' || (tierFilter === 'spendable' ? isSpendable(r) : tierFilter === 'unsupported' ? tierOf(r) === 'unsupported' : tierOf(r) === 'attention' || tierOf(r) === 'limited')), sort), [base, tierFilter, sort]);
  const insights = useMemo(() => buildInsights(rows, overview, shown, spendUsd), [rows, overview, shown, spendUsd]); // eslint-disable-line react-hooks/exhaustive-deps
  const tiers: ReturnType<typeof tierSummary> = useMemo(() => tierSummary(rows, overview.totalValueUsd), [rows, overview.totalValueUsd]);
  const selected = (open ? rows.find((r) => r.asset.key === open) : null) ?? list[0] ?? rows[0] ?? null;
  const pick = (key: string) => { setOpen(key); requestAnimationFrame(() => document.getElementById('intel-analysis')?.scrollIntoView({ behavior: 'smooth', block: 'start' })); };

  if (p.scanning && rows.length === 0) return <Skeleton w="100%" h="220px" />;
  if (rows.length === 0) {
    return (
      <div className="empty-state">
        <Icon name="wallet" size={24} />
        <p>No assets to analyse yet. Intelligence appears once your wallet scan finds tokens.</p>
      </div>
    );
  }

  const score = overview.score;
  const tone = scoreTone(score);
  const nearby = rows.filter((r) => r.asset.support === 'unsupported');
  const unsupportedValue = nearby.reduce((a, r) => a + (r.valueUsd ?? 0), 0);
  const limitedCount = rows.filter((r) => r.marketState === 'none' || r.marketState === 'partial' || (!r.verified && r.market === null)).length;
  return (
    <div className="intel">
      <section className="ix-hero" aria-label="Portfolio spendability">
        <div className="ix-card ix-gauge-card">
          <h2>Your portfolio’s spending readiness</h2>
          <div className="ix-gauge-wrap">
            <Gauge score={score} tone={tone} />
            <div className="ix-gauge-center">
              <strong className={tone}>{score === null ? '–' : Math.round(score)}</strong>
              <span className="muted small">out of 100</span>
            </div>
            {score !== null && <span className={`ix-pill ix-gauge-pill ${tierKey(score)}`}><Icon name="check" size={14} />{tierLabel(score)}</span>}
          </div>
          <p className="muted small ix-gauge-note">
            {score === null
              ? overview.routePending > 0 ? `Checking which of your assets have a working route… ${checkedCount} of ${candidates.length} done.${failedSlots.length > 0 ? ` ${failedSlots.length} failed: ${failedSlots[0].message}` : ''}`
                : `No asset with a working SpendX route and enough data yet, so there is no score.${failedSlots.length > 0 ? ` ${failedSlots.length} route ${failedSlots.length === 1 ? 'check' : 'checks'} failed: ${failedSlots[0].message}` : candidates.length === 0 ? ' None of your assets is both supported by SpendX and worth at least $1.' : ''}`
              : `Weighted by value across ${overview.discovered - overview.unpricedCount} priced ${overview.discovered - overview.unpricedCount === 1 ? 'asset' : 'assets'}. Assets without a 1Click route count as 0.`}
          </p>
          <div className="intel-spend">
            <span className="muted small">Score for spending about</span>
            <div className="seg" role="group" aria-label="Amount to spend">
              {SPEND_CHOICES.map((n) => <button key={n} type="button" aria-pressed={spendUsd === n} onClick={() => changeSpend(n)}>${n}</button>)}
            </div>
            <button type="button" className="link small" onClick={recheckAll}>Recheck routes</button>
          </div>
        </div>

        <div className="ix-side">
          <div className="ix-stats">
            <div className="ix-card ix-stat"><div className="ix-stat-top"><span>Spendable now</span><Icon name="wallet" size={20} /></div><strong>{shown(overview.spendableValueUsd)}</strong><span className="muted small">{overview.spendableShare === null ? 'Nothing priced yet' : `${Math.round(overview.spendableShare * 100)}% of ${shown(overview.totalValueUsd)}`}</span></div>
            <div className="ix-card ix-stat"><div className="ix-stat-top"><span>Assets with routes</span><Icon name="route" size={20} /></div><strong>{overview.withRoute}{overview.routePending > 0 && <small className="muted"> +{overview.routePending} checking</small>}</strong><span className="muted small">of {overview.discovered} {overview.discovered === 1 ? 'asset' : 'assets'} in this wallet</span></div>
            <div className="ix-card ix-stat"><div className="ix-stat-top"><span>Unsupported assets</span><Icon name="xCircle" size={20} /></div><strong>{nearby.length}</strong><span className="muted small">{shown(unsupportedValue)} cannot be spent yet</span></div>
            <div className="ix-card ix-stat"><div className="ix-stat-top"><span>Limited market data</span><Icon name="info" size={20} /></div><strong>{limitedCount}</strong><span className="muted small">Missing CoinGecko data (NEAR Intents fills in the price)</span></div>
          </div>
          <div className="ix-card ix-sources">
            <span><i />Holdings: <b>Wallet RPC</b></span>
            <span><i />Markets: <b>CoinGecko</b></span>
            <span><i />Routes: <b>NEAR Intents 1Click</b></span>
            <small className="muted">Snapshot {new Date(now).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}</small>
          </div>
        </div>
      </section>

      <ul className="intel-notes muted small">
        <li>Supported means listed by NEAR Intents. Route available means a live quote worked just now. Neither means a payment succeeded.</li>
        {overview.unpricedCount > 0 && <li>{overview.unpricedCount} {overview.unpricedCount === 1 ? 'asset has' : 'assets have'} no price and {overview.unpricedCount === 1 ? 'is' : 'are'} left out of every USD figure.</li>}
        {p.catalogMissing && <li className="warn">The SpendX token list could not be loaded, so support is unknown for these assets.</li>}
        {p.discoveryError && <li className="warn">Your Solana wallet could not be scanned for other tokens ({p.discoveryError}). Only SpendX-supported tokens are shown.</li>}
        {p.coverageNotes.map((n) => <li key={n}>{n} This is not a complete wallet inventory.</li>)}
      </ul>

      <section className="ix-card ix-tiers" aria-label="Spendable versus unsupported">
        <h2>Spendable vs unsupported</h2>
        <p className="muted small">Portfolio value grouped by spendability tier</p>
        <div className="ix-tierbar" role="img" aria-label="Value by tier">
          {tiers.filter((x) => x.value > 0).map((x) => <i key={x.tier} className={x.tier} style={{ flexGrow: x.value }} />)}
        </div>
        <ul className="ix-tierlist">
          {tiers.filter((x) => x.count > 0).map((x) => (
            <li key={x.tier}>
              <i className={`ix-dot ${x.tier}`} />
              <div>
                <div className="ix-tier-head"><span className="ix-tier-name"><Icon name={TIERS[x.tier].icon} size={15} />{TIERS[x.tier].label}</span><strong>{x.value > 0 ? shown(x.value) : 'Unpriced'}</strong></div>
                <p className="muted small">{x.count} {x.count === 1 ? 'asset' : 'assets'}{x.value > 0 && overview.totalValueUsd > 0 ? `, ${Math.round((x.value / overview.totalValueUsd) * 100)}% of value` : ''}. {TIERS[x.tier].note}</p>
              </div>
            </li>
          ))}
        </ul>
      </section>

      {insights.length > 0 && (
        <section aria-label="What stands out">
          <div className="ix-section-head"><h2>What stands out</h2><p className="muted small">Generated from the same data as the score</p></div>
          <div className="ix-insights">
            {insights.map((n) => (
              <article key={n.title} className={`ix-card ix-insight ${n.kind}`}>
                <span className="ix-kind"><Icon name={n.kind === 'strength' ? 'check' : n.kind === 'watch' ? 'alert' : n.kind === 'noroute' ? 'xCircle' : 'info'} size={15} />{n.kind === 'strength' ? 'Strength' : n.kind === 'watch' ? 'Watch' : n.kind === 'noroute' ? 'No route' : 'Note'}</span>
                <h3>{n.title}</h3>
                <p className="muted">{n.body}</p>
                {n.target && <button type="button" className="ix-link" onClick={() => pick(n.target as string)}>View the analysis <Icon name="arrow" size={15} /></button>}
              </article>
            ))}
          </div>
        </section>
      )}

      <section className="ix-card ix-rank" aria-label="Spendability rankings">
        <div className="ix-rank-head">
          <div><h2>Spendability rankings</h2><p className="muted small">Select an asset to see why it scored the way it did</p></div>
          <label className="ix-sort muted small">Sort by
            <select value={sort} onChange={(e) => setSort(e.target.value as SortKey)} aria-label="Sort by"><option value="score">Spendability</option><option value="value">Value</option></select>
          </label>
        </div>
        <div className="intel-filters">
          <div className="filter-row" role="group" aria-label="Filter by readiness">
            {([['all', 'All'], ['spendable', 'Spendable'], ['attention', 'Needs attention'], ['unsupported', 'Unsupported']] as const).map(([k, label]) => (
              <button key={k} type="button" className="filter-chip" aria-pressed={tierFilter === k} onClick={() => setTierFilter(k)}>{label} <span className="ix-count">{counts[k]}</span></button>
            ))}
          </div>
          <label className="intel-search">
            <Icon name="search" size={16} />
            <input type="search" placeholder="Search name, symbol or mint" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search assets" />
          </label>
          {networks.length > 1 && (
            <div className="filter-row" role="group" aria-label="Filter by network">
              <button type="button" className="filter-chip" aria-pressed={network === 'all'} onClick={() => setNetwork('all')}>All networks</button>
              {networks.map((n) => (
                <button key={n} type="button" className="filter-chip" aria-pressed={network === n} onClick={() => setNetwork(n)}><ChainIcon chain={n} small />{chainLabel(n)}</button>
              ))}
            </div>
          )}
        </div>
        <div className="ix-table">
          <div className="ix-row ix-thead"><span>#</span><span>Asset</span><span>Spendability</span><span className="num">2% depth</span><span className="num">Daily move</span><span className="num">Cost on ${spendUsd}</span></div>
          {list.length === 0 && <p className="muted small" style={{ padding: 'var(--s4) var(--s2)' }}>No assets match these filters.</p>}
          {list.map((r, i) => {
            const t = tierOf(r);
            const vol = dailyVolatility(r.market?.sparkline);
            const cost = costOf(r);
            return (
              <button key={`${r.asset.key}|${r.asset.address}`} type="button" className={`ix-row ix-trow ${selected?.asset.key === r.asset.key ? 'on' : ''}`} aria-pressed={selected?.asset.key === r.asset.key} onClick={() => pick(r.asset.key)}>
                <span className="muted">{i + 1}</span>
                <span className="ix-asset">
                  <AssetIcon row={r} />
                  <span className="intel-name"><strong>{r.symbol === 'Unknown' ? r.title : r.symbol}{!r.verified && <span className="badge warn" title="Not listed on CoinGecko: its name comes from the token itself">Unverified</span>}</strong><small className="muted">{chainLabel(r.asset.network)} · {r.valueUsd === null ? 'Unpriced' : shown(r.valueUsd)}</small></span>
                </span>
                <span className="ix-score">
                  <b className={scoreTone(r.spend.score)}>{r.spend.score === null ? '–' : Math.round(r.spend.score)}</b>
                  <i className="ix-meter"><u className={t} style={{ width: `${r.spend.score ?? 0}%` }} /></i>
                  <span className={`ix-pill ${t}`}><Icon name={TIERS[t].icon} size={13} />{TIERS[t].label}</span>
                </span>
                <span className="num">{r.market?.liquidityUsd != null ? compact(r.market.liquidityUsd) : r.marketState === 'loading' ? '…' : 'No data'}</span>
                <span className="num">{vol === null ? (r.marketState === 'loading' ? '…' : 'No data') : `${(vol * 100).toFixed(1)}%`}</span>
                <span className="num">{cost !== null ? `${cost.toFixed(2)}%` : r.asset.support === 'unsupported' || r.routeState === 'unavailable' ? 'No route' : r.routeSlot?.status === 'loading' ? 'Checking…' : '–'}</span>
              </button>
            );
          })}
        </div>
      </section>

      {selected && <AssetDetail row={selected} rank={list.findIndex((r) => r.asset.key === selected.asset.key) + 1} share={overview.totalValueUsd > 0 && selected.valueUsd !== null ? selected.valueUsd / overview.totalValueUsd : null} now={now} spendUsd={spendUsd} onRecheck={() => void checkRoute(selected)} shown={shown} hide={hide} />}
      <p className="muted small intel-attrib">Market data: <CoinGeckoCredit />. Route data: NEAR Intents 1Click dry quotes (no funds move). Scores are calculated from these measurements, not from opinion.</p>
    </div>
  );
}

// ---------- tiers, insights and small helpers ----------

type Tier = 'high' | 'good' | 'attention' | 'unsupported' | 'limited';
const TIERS: Record<Tier, { label: string; icon: IconName; note: string }> = {
  high: { label: 'High', icon: 'check', note: '80 to 100. Cheap and dependable to spend.' },
  good: { label: 'Good', icon: 'check', note: '60 to 79. Spendable, with some cost or price risk.' },
  attention: { label: 'Needs attention', icon: 'alert', note: 'Under 60, or no working route right now.' },
  unsupported: { label: 'Unsupported', icon: 'xCircle', note: 'Not in the SpendX token list, so it cannot be spent.' },
  limited: { label: 'Limited data', icon: 'info', note: 'Not enough market data to price or score it.' },
};
const tierKey = (score: number): Tier => (score >= 80 ? 'high' : score >= 60 ? 'good' : 'attention');
const tierLabel = (score: number) => TIERS[tierKey(score)].label;

function tierOf(r: IntelRow): Tier {
  if (r.asset.support === 'unsupported') return 'unsupported';
  const s = r.spend.score;
  if (s === null) return 'limited';
  if (r.routeState === 'unavailable') return 'attention';
  return tierKey(s);
}
const isSpendable = (r: IntelRow) => r.spend.spendable && (r.spend.score ?? 0) >= 60;

function tierSummary(rows: IntelRow[], _total: number): { tier: Tier; count: number; value: number }[] {
  return (['high', 'good', 'attention', 'unsupported', 'limited'] as Tier[]).map((tier) => {
    const mine = rows.filter((r) => tierOf(r) === tier);
    return { tier, count: mine.length, value: mine.reduce((a, r) => a + (r.valueUsd ?? 0), 0) };
  });
}

/** Cheapest working probe, as a percent of the amount quoted. Null when there is no fresh quote. */
function costOf(r: IntelRow): number | null {
  const s = r.routeSlot;
  if (!s || s.status !== 'done' || r.routeStale || !(s.result.amountUsd > 0)) return null;
  const costs = s.result.probes.filter((x) => x.ok && x.estimatedCostUsd != null).map((x) => x.estimatedCostUsd as number);
  return costs.length ? (Math.min(...costs) / s.result.amountUsd) * 100 : null;
}

const STABLES = new Set(['USDC', 'USDT', 'DAI', 'USDE', 'FDUSD', 'PYUSD', 'USDS']);
interface Insight { kind: 'strength' | 'watch' | 'noroute' | 'note'; title: string; body: string; target?: string }

/** Plain-language findings, each computed from the rows themselves: nothing here is written in advance. */
function buildInsights(rows: IntelRow[], ov: Overview, shown: (n: number | null) => string, spendUsd: number): Insight[] {
  const out: Insight[] = [];
  const total = ov.totalValueUsd;
  const name = (r: IntelRow) => (r.symbol === 'Unknown' ? r.title : r.symbol);
  if (ov.spendableShare !== null && total > 0 && ov.routePending === 0) {
    const pct = Math.round(ov.spendableShare * 100);
    out.push({ kind: pct >= 60 ? 'strength' : 'watch', title: `${pct}% of this portfolio is spendable`, body: `${shown(ov.spendableValueUsd)} sits in assets with a live 1Click route. The other ${shown(total - ov.spendableValueUsd)} cannot be spent through SpendX today.` });
  }
  const stuck = rows.filter((r) => (r.asset.support === 'unsupported' || r.routeState === 'unavailable') && (r.valueUsd ?? 0) > 0 && (r.spend.marketScore ?? 0) >= 60).sort((a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0));
  if (stuck[0]) {
    const r = stuck[0];
    out.push({ kind: 'noroute', title: `${name(r)} trades well but has no route`, body: `${name(r)} has a market score of ${Math.round(r.spend.marketScore as number)} out of 100, yet 1Click does not support it on ${chainLabel(r.asset.network)}. Its ${shown(r.valueUsd)} cannot be spent until a route opens.${stuck.length > 1 ? ` ${stuck.length - 1} other ${stuck.length === 2 ? 'asset is' : 'assets are'} in the same position.` : ''}`, target: r.asset.key });
  }
  const costly = rows.map((r) => ({ r, c: costOf(r) })).filter((x): x is { r: IntelRow; c: number } => x.c !== null && x.c >= 0.5).sort((a, b) => b.c - a.c)[0];
  const cheapest = rows.map((r) => ({ r, c: costOf(r) })).filter((x): x is { r: IntelRow; c: number } => x.c !== null).sort((a, b) => a.c - b.c)[0];
  if (costly) out.push({ kind: 'watch', title: `Spending ${name(costly.r)} costs ${costly.c.toFixed(2)}%`, body: `Converting ${shown(costly.r.routeSlot?.status === 'done' ? costly.r.routeSlot.result.amountUsd : spendUsd)} of ${name(costly.r)} loses about ${costly.c.toFixed(2)}% to fees and price impact.${cheapest && cheapest.r !== costly.r ? ` Your cheapest asset to spend is ${name(cheapest.r)} at ${cheapest.c.toFixed(2)}%.` : ''}`, target: costly.r.asset.key });
  const jumpy = rows.map((r) => ({ r, v: dailyVolatility(r.market?.sparkline) })).filter((x): x is { r: IntelRow; v: number } => x.v !== null && x.v >= 0.06 && (x.r.valueUsd ?? 0) > 0).sort((a, b) => (b.r.valueUsd ?? 0) - (a.r.valueUsd ?? 0))[0];
  if (jumpy && total > 0) out.push({ kind: 'watch', title: `${name(jumpy.r)} moves ${(jumpy.v * 100).toFixed(1)}% a day`, body: `It makes up ${Math.round(((jumpy.r.valueUsd ?? 0) / total) * 100)}% of this portfolio and moves about ${(jumpy.v * 100).toFixed(1)}% a day on average, so the amount it can pay can shift quickly.`, target: jumpy.r.asset.key });
  const partial = rows.filter((r) => r.marketState === 'partial');
  if (partial.length > 0) out.push({ kind: 'note', title: partial.length === 1 ? 'One asset is priced by NEAR Intents only' : `${partial.length} assets are priced by NEAR Intents only`, body: `CoinGecko has no market data for ${partial.length === 1 ? name(partial[0]) : `${name(partial[0])} and ${partial.length - 1} more`}, so ${partial.length === 1 ? 'its' : 'their'} price comes from the NEAR Intents token list. Volume, price history and pool depth are not measured, which lowers the confidence of the score.`, target: partial[0].asset.key });
  const blind = rows.filter((r) => r.marketState === 'none');
  if (blind.length > 0) out.push({ kind: 'note', title: blind.length === 1 ? 'One asset has no market data' : `${blind.length} assets have no market data`, body: `${blind.length === 1 ? `${name(blind[0])} is` : `${name(blind[0])} and ${blind.length - 1} more are`} not listed on CoinGecko, so SpendX cannot price, score or verify ${blind.length === 1 ? 'it' : 'them'}. Treat unverified tokens with care.`, target: blind[0].asset.key });
  const stables = rows.filter((r) => STABLES.has(r.symbol.toUpperCase()) && isSpendable(r));
  const spendableTotal = ov.spendableValueUsd;
  if (stables.length > 0 && spendableTotal > 0) {
    const v = stables.reduce((a, r) => a + (r.valueUsd ?? 0), 0);
    out.push({ kind: 'strength', title: `Stablecoins make up ${Math.round((v / spendableTotal) * 100)}% of what you can spend`, body: 'They hold their value between quote and payment, which makes them the most dependable way to pay.', target: stables[0].asset.key });
  }
  return out.slice(0, 6);
}

function Gauge({ score, tone }: { score: number | null; tone: string }) {
  const r = 78, C = 2 * Math.PI * r, arc = C * 0.75;
  const pct = score === null ? 0 : Math.max(0, Math.min(100, score)) / 100;
  return (
    <svg className={`ix-gauge ${tone}`} viewBox="0 0 200 200" role="img" aria-label={score === null ? 'No score yet' : `Score ${Math.round(score)} out of 100`}>
      <circle className="ix-gauge-track" cx="100" cy="100" r={r} strokeDasharray={`${arc} ${C}`} transform="rotate(135 100 100)" />
      {pct > 0 && <circle className="ix-gauge-fill" cx="100" cy="100" r={r} strokeDasharray={`${arc * pct} ${C}`} transform="rotate(135 100 100)" />}
    </svg>
  );
}

function AssetIcon({ row }: { row: IntelRow }) {
  // Look-alike safe: a token known only by a mint address never borrows the logo of a famous symbol.
  if (row.asset.source === 'wallet-discovery') {
    return row.icon // only set for CoinGecko-listed tokens
      ? <span className="token-icon has-img small" aria-hidden="true"><img src={row.icon} alt="" draggable={false} referrerPolicy="no-referrer" /></span>
      : <TokenIcon symbol={row.symbol.slice(0, 2)} chain={row.asset.network} small plain />;
  }
  return <TokenIcon symbol={row.symbol} chain={row.asset.network} small />;
}

const compact = (n: number | null) => (n === null ? 'Unavailable' : n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}k` : `$${n.toFixed(2)}`);
const price = (n: number | null) => (n === null ? 'Unavailable' : n >= 1 ? `$${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}` : `$${n.toPrecision(3)}`);
const signed = (n: number) => `${n > 0 ? '+' : ''}${n.toFixed(1)}%`;

function Chg({ label, v }: { label: string; v: number | null }) {
  return <span className={`ix-chg ${v === null ? '' : v >= 0 ? 'up' : 'down'}`}>{label} <b>{v === null ? '–' : signed(v)}</b></span>;
}

function AssetDetail({ row, rank, share, now, spendUsd, onRecheck, shown, hide }: { row: IntelRow; rank: number; share: number | null; now: number; spendUsd: number; onRecheck: () => void; shown: (n: number | null) => string; hide: boolean }) {
  const m = row.market;
  const vol = dailyVolatility(m?.sparkline);
  // CoinGecko's 7-day sparkline is hourly with no timestamps, so spread it evenly back from the time it was read.
  const readAt = m?.observedAt ? Date.parse(m.observedAt) : NaN;
  const endAt = Number.isFinite(readAt) ? readAt : now;
  const points = m?.sparkline && m.sparkline.length > 1
    ? m.sparkline.map((v, i, arr) => ({ t: endAt - (arr.length - 1 - i) * ((7 * 86_400_000) / (arr.length - 1)), v }))
    : null;
  const week = m?.sparkline && m.sparkline.length > 1 && m.sparkline[0] > 0 ? (m.sparkline[m.sparkline.length - 1] / m.sparkline[0] - 1) * 100 : null;
  const slot = row.routeSlot;
  const result = slot?.status === 'done' ? slot.result : null;
  const canCheck = row.asset.support === 'supported' && !!row.asset.catalogAssetId && probeAmountUsd(row.valueUsd, spendUsd) !== null;
  const t = tierOf(row);
  const ms = row.spend.marketScore;
  return (
    <section id="intel-analysis" className="ix-card ix-detail" role="region" aria-label={`${row.title} analysis`}>
      <div className="ix-detail-head">
        <div className="ix-detail-id">
          <AssetIcon row={row} />
          <div>
            <span className="ix-eyebrow">Asset analysis{rank > 0 ? ` · rank ${rank}` : ''}</span>
            <h2>{row.symbol === 'Unknown' ? row.title : row.symbol} <span className="muted">{chainLabel(row.asset.network)}</span></h2>
            <small className="muted ix-addr">{row.asset.contract ? row.asset.contract : 'native coin'}</small>
          </div>
        </div>
        <dl className="ix-detail-facts">
          <div><dt>Spendability</dt><dd><b className={scoreTone(row.spend.score)}>{row.spend.score === null ? '–' : Math.round(row.spend.score)}</b><span className={`ix-pill ${t}`}><Icon name={TIERS[t].icon} size={13} />{TIERS[t].label}</span></dd></div>
          <div><dt>Market score</dt><dd><b>{ms === null ? '–' : Math.round(ms)}</b>{ms !== null && <span className="muted small">{ms >= 70 ? 'Strong' : ms >= 45 ? 'Fair' : 'Weak'}</span>}</dd></div>
          <div><dt>Balance</dt><dd><b>{hide ? HIDDEN : formatAmount(row.asset.amount)}</b><span className="muted small">{row.symbol}</span></dd></div>
          <div><dt>Value</dt><dd><b>{shown(row.valueUsd)}</b>{share !== null && <span className="muted small">{Math.round(share * 100)}%</span>}</dd></div>
        </dl>
      </div>

      <div className="ix-cols">
        <div className="ix-col">
          <h3>Why this score</h3>
          <p className="muted small">{row.spend.explanation}</p>
          <ul className="ix-factors">
            {row.spend.components.map((c) => {
              const max = Math.round(c.weight * 100);
              return (
                <li key={c.key}>
                  <div className="ix-factor-head"><span>{COMPONENT_NAME[c.key]}</span><span className={scoreTone(c.score)}>{c.score === null ? 'Not measured' : <><b>{Math.round(c.score * c.weight)}</b><small className="muted">/{max}</small></>}</span></div>
                  <div className="intel-bar" aria-hidden="true"><i style={{ width: `${c.score ?? 0}%` }} className={c.score === null ? 'none' : ''} /></div>
                  <small className="muted">{c.detail}</small>
                </li>
              );
            })}
          </ul>
          <p className="muted small">{confidenceLabel(row.spend.confidence)} · {Math.round(row.spend.coverage * 100)}% of the score measured.{row.spend.score !== null && row.spend.coverage < 1 ? ' Unmeasured parts are left out and the rest re-weighted, not counted as zero.' : ''} Market-only score: {ms === null ? 'not available' : Math.round(ms)}. Liquidity is judged against a {shown(row.spendUsd)} spend.</p>
        </div>

        <div className="ix-col">
          <h3>Market conditions</h3>
          <p className="muted small">Price, liquidity and volatility from CoinGecko, with NEAR Intents as the fallback</p>
          {row.marketState === 'loading' ? <Skeleton w="100%" h="180px" /> : row.marketState === 'error' ? <p className="warn small">CoinGecko could not be reached. Market figures are unavailable right now.</p> : row.marketState === 'none' ? <p className="muted small">Neither CoinGecko nor the NEAR Intents token list has market data for this token.</p> : (
            <>
              {row.marketState === 'partial' && <p className="muted small">{m?.status === 'error' ? 'CoinGecko could not be reached, so' : 'CoinGecko has no market data for this token, so'} the price below comes from the NEAR Intents token list. Volume, history and pool depth are unavailable.</p>}
              <div className="ix-price">{price(row.priceUsd)}</div>
              <div className="ix-chgs"><Chg label="24h" v={m?.change24hPct ?? null} /><Chg label="7d" v={week} /></div>
              {points ? (
                <LineChart id="ix" height={220} points={points} formatValue={price} ariaLabel="Price over the last 7 days, hourly. Move over the chart to read the price at each point." />
              ) : <p className="muted small">No price history for this token, so price movement and volatility are not shown.</p>}
              {points && <p className="muted small">Price per token, hourly, last 7 days. This is the token’s market price, not your portfolio’s value.</p>}
              <dl className="ix-mstats">
                <div><dt>Market cap</dt><dd>{compact(m?.marketCapUsd ?? null)}</dd></div>
                <div><dt>24h volume</dt><dd>{compact(m?.volume24hUsd ?? null)}</dd></div>
                <div><dt>Pool liquidity</dt><dd>{compact(m?.liquidityUsd ?? null)}</dd></div>
                <div><dt>Average daily move</dt><dd>{vol === null ? 'Unavailable' : `${(vol * 100).toFixed(1)}%`}</dd></div>
                <div><dt>Updated</dt><dd>{ageLabel(m?.observedAt ?? null, now)}{m?.stale ? ' (last known)' : ''}</dd></div>
              </dl>
            </>
          )}
          {row.priceIgnored && <p className="warn small">This token isn’t listed on CoinGecko and has too little liquidity behind its price, so the price is ignored and it is left out of USD totals.</p>}
          {!row.verified && <p className="muted small">Unverified: the name and symbol come from the token itself and can imitate a real token. Check the address.</p>}
          {row.asset.frozenRaw > 0n && <p className="warn small">Part of this balance sits in frozen token accounts and cannot be sent.</p>}
        </div>

        <div className="ix-col">
          <h3>1Click routes</h3>
          <p className="muted small">Quotes for {shown(result?.amountUsd ?? row.spendUsd)} of {row.symbol}</p>
          {row.asset.support === 'unsupported' && <p className="small">Not in the SpendX (NEAR Intents) token list, so it can’t be used for payments or swaps here. It is still counted in your wallet value.</p>}
          {row.asset.support === 'unknown' && <p className="muted small">The SpendX token list is unavailable, so support can’t be determined.</p>}
          {row.asset.support === 'supported' && (
            <>
              <p className="small"><strong>{routeLabel(row.routeState, row.routeStale)}</strong>{result && !row.routeStale && <span className="muted"> · checked {ageLabel(result.checkedAt, now)}</span>}</p>
              {slot?.status === 'loading' && <Skeleton w="100%" h="64px" />}
              {slot?.status === 'failed' && <p className="warn small">The route check failed: {slot.message}</p>}
              {result && !row.routeStale && (
                <ul className="ix-routes">
                  {result.probes.map((pr, i) => {
                    const pct = pr.ok && pr.estimatedCostUsd != null && result.amountUsd > 0 ? (pr.estimatedCostUsd / result.amountUsd) * 100 : null;
                    return (
                      <li key={i} className={pr.ok ? '' : 'off'}>
                        <TokenIcon symbol={pr.to.symbol ?? '?'} chain={pr.to.blockchain} small />
                        <div className="ix-route-main"><strong>{pr.to.symbol ?? 'Unknown'} on {chainLabel(pr.to.blockchain)}</strong>{pr.ok ? (pr.timeEstimateSeconds ? <small className="muted"><Icon name="clock" size={12} /> about {pr.timeEstimateSeconds}s</small> : null) : <small className="muted">{pr.reason ?? 'no quote'}</small>}</div>
                        {pr.ok && <div className="ix-route-out"><strong>{pr.estimatedOutFormatted} {pr.to.symbol}</strong>{pct !== null && <small className="muted">{pct.toFixed(2)}% cost</small>}</div>}
                      </li>
                    );
                  })}
                </ul>
              )}
              {row.routeStale && <p className="warn small">The last quote has expired. Quotes are only good for about two minutes.</p>}
              {canCheck
                ? <button type="button" className="link small" onClick={onRecheck} disabled={slot?.status === 'loading'}>{slot ? 'Check route again' : 'Check route'}</button>
                : <p className="muted small">{hide ? 'Too small to check a route' : 'Balance is under $1, too small to quote a route.'}</p>}
              <p className="muted small">A route means a live quote exists. It is not a promise the payment will succeed, and nothing was sent. In the app, 1Click quotes again right before you confirm.</p>
              {row.routeState === 'available' && <a className="cta" href="#/payments">Spend {row.symbol} <Icon name="arrowUpRight" size={16} /></a>}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
