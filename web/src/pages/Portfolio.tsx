import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api.ts';
import { errorMessage } from '../lib/errors.ts';
import { readBalances } from '../lib/balances.ts';
import type { BalanceRow } from '../lib/balances.ts';
import { evmChainFor } from '../lib/chains.ts';
import { chainLabel, formatTokenPrice, tokenOptionLabel } from '../lib/labels.ts';
import { HIDDEN, SMALL_BALANCE_USD } from '../lib/settings.ts';
import { loadPortfolioHistory, onLocalDataCleared, savePortfolioHistory } from '../lib/local-data.ts';
import { useSettings } from '../settings/SettingsContext.tsx';
import { addSnapshot, dailyChange, failedCount, formatAmount, formatChange, portfolioTargets, priceHistoryChange, sinceLabel, toHoldings, totalUsd } from '../lib/portfolio.ts';
import type { PortfolioTarget, Range, Snapshot } from '../lib/portfolio.ts';
import type { CatalogChain } from '../lib/types.ts';
import { assetKey, buildInventory, catalogKeys } from '../../../shared/src/wallet-inventory.ts';
import type { DiscoveredSplToken } from '../../../shared/src/wallet-inventory.ts';
import { buildRows } from '../lib/intelligence.ts';
import type { IntelRow, MarketInfo } from '../lib/intelligence.ts';
import { PortfolioIntelligence } from './PortfolioIntelligence.tsx';
import { ChainIcon, Icon, Skeleton, TokenIcon } from '../components/Icon.tsx';
import { CoinGeckoCredit } from '../components/CoinGeckoCredit.tsx';
import { LineChart } from '../components/LineChart.tsx';
import { useWallets } from '../wallets/WalletContext.tsx';
import { useReturns } from '../components/TabPane.tsx';

/** Networks scanned at once. Public RPC endpoints rate-limit, so this stays small. */
const CHAINS_AT_ONCE = 2;

type Scan = { targets: PortfolioTarget[]; rows: BalanceRow[] };
/** Independent Solana discovery: what the wallet holds beyond the SpendX token list. */
type Discovery = { address: string; tokens: DiscoveredSplToken[]; notes: string[] } | { error: string };

export function Portfolio() {
  const w = useWallets();
  const { settings, money } = useSettings();
  const hide = settings.hideBalances;
  const shownMoney = (usd: number) => (hide ? HIDDEN : money(usd));
  const [chains, setChains] = useState<CatalogChain[]>([]);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [scans, setScans] = useState<Record<string, Scan>>({});
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [chainFilter, setChainFilter] = useState('all');
  const [history, setHistory] = useState<Snapshot[]>([]);
  const [series, setSeries] = useState<Record<string, number[]>>({});
  const [range, setRange] = useState<Range>('24h');
  const [histState, setHistState] = useState<'loading' | 'ready' | 'unavailable'>('loading');
  const [histTry, setHistTry] = useState(0);
  const [histError, setHistError] = useState<string | null>(null);
  const [tab, setTab] = useState<'holdings' | 'intelligence'>('holdings');
  const [intelOpened, setIntelOpened] = useState(false);
  const [disc, setDisc] = useState<Discovery | null>(null);
  const [market, setMarket] = useState<Record<string, MarketInfo>>({});
  const [marketBusy, setMarketBusy] = useState(false);
  const run = useRef(0);
  const recorded = useRef(0);
  const lastScan = useRef(0);
  const returns = useReturns();

  const evmAddr = w.evm?.address ?? null;
  const svmAddr = w.svm?.address ?? null;
  const nearAddr = w.near?.address ?? null;
  const connected = !!(evmAddr || svmAddr || nearAddr);
  const walletKey = [evmAddr, svmAddr, nearAddr].join('|');

  useEffect(() => { api.catalog().then((c) => setChains(c.chains)).catch((e) => setLoadErr(errorMessage(e))); }, []);

  /** `quiet` keeps what is on screen while fresh balances arrive (used when coming back to the tab). */
  const scan = useCallback((quiet = false) => {
    const id = ++run.current;
    lastScan.current = Date.now();
    if (!quiet) { setScans({}); setDisc(null); }
    const targets = portfolioTargets(chains, w.adapterFor, (b) => evmChainFor(b)?.nativeCurrency);
    const byChain = new Map<string, PortfolioTarget[]>();
    for (const t of targets) byChain.set(t.blockchain, [...(byChain.get(t.blockchain) ?? []), t]);
    const queue = [...byChain.entries()];
    setProgress({ done: 0, total: queue.length });
    // Independent of the SpendX token list: ask a Solana wallet what it actually holds. Read-only; no signing and no wallet prompt.
    const svm = w.adapterFor('svm');
    const svmAddress = svm?.getAddress();
    if (svm?.discoverAssets && svmAddress) {
      svm.discoverAssets()
        .then((d) => { if (run.current === id) setDisc({ address: svmAddress, tokens: d.tokens, notes: d.notes }); })
        .catch((e) => { if (run.current === id) setDisc({ error: errorMessage(e) }); });
    }
    if (queue.length === 0) return;
    let next = 0;
    const worker = async () => {
      for (let i = next++; i < queue.length; i = next++) {
        const [chain, list] = queue[i];
        const rows = await readBalances(list, w.adapterFor);
        if (run.current !== id) return; // a newer scan replaced this one
        setScans((s) => ({ ...s, [chain]: { targets: list, rows } }));
        setProgress((p) => ({ ...p, done: p.done + 1 }));
      }
    };
    void Promise.all(Array.from({ length: Math.min(CHAINS_AT_ONCE, queue.length) }, worker));
  }, [chains, w.adapterFor]);

  // Scan again whenever the catalog arrives or a wallet connects, disconnects or changes account.
  useEffect(() => {
    if (!connected || chains.length === 0) { run.current++; setScans({}); setDisc(null); setProgress({ done: 0, total: 0 }); return; }
    scan();
    return () => { run.current++; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [walletKey, chains]);

  // Coming back to this tab: refresh balances in the background (no skeleton, nothing disappears), at most once a minute.
  useEffect(() => {
    if (returns === 0 || !connected || chains.length === 0 || Date.now() - lastScan.current < 60_000) return;
    scan(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [returns]);

  const all = useMemo(() => Object.values(scans), [scans]);
  const holdings = useMemo(() => toHoldings(all.flatMap((s) => s.targets), all.flatMap((s) => s.rows)), [all]);
  const failed = useMemo(() => failedCount(all.flatMap((s) => s.rows)), [all]);
  // "Hide small balances" only trims the list; the total above still counts everything.
  const visible = useMemo(() => (settings.hideSmall ? holdings.filter((h) => h.value === null || h.value >= SMALL_BALANCE_USD) : holdings), [holdings, settings.hideSmall]);
  const smallHidden = holdings.length - visible.length;
  const heldChains = useMemo(() => [...new Set(visible.map((h) => h.target.blockchain))].sort(), [visible]);
  const shown = chainFilter === 'all' ? visible : visible.filter((h) => h.target.blockchain === chainFilter);
  const scanning = progress.total > 0 && progress.done < progress.total;
  const unpriced = holdings.some((h) => h.value === null);

  useEffect(() => { if (chainFilter !== 'all' && !heldChains.includes(chainFilter) && !scanning) setChainFilter('all'); }, [chainFilter, heldChains, scanning]);

  useEffect(() => { setHistory(connected ? loadPortfolioHistory(walletKey) : []); }, [walletKey, connected]);
  useEffect(() => onLocalDataCleared(() => setHistory([])), []);

  // ---- Wallet inventory (independent of the SpendX catalog) -------------------------------------------------------
  const keys = useMemo(() => (chains.length ? catalogKeys(chains) : null), [chains]);
  const discovered = disc && !('error' in disc) ? disc : null;
  const inventory = useMemo(() => buildInventory({
    catalogHoldings: holdings.map((h) => ({
      assetId: h.target.assetId, blockchain: h.target.blockchain, symbol: h.target.symbol, decimals: h.target.decimals,
      contractAddress: h.target.contractAddress ?? null, amount: h.amount, address: h.target.address, price: h.target.price,
    })),
    discovered: discovered ? [{ address: discovered.address, tokens: discovered.tokens }] : [],
    keys,
  }), [holdings, discovered, keys]);
  // Tokens the wallet holds that SpendX does not list: shown in their own block, never offered in a payment selector.
  const extras = useMemo(() => inventory.filter((a) => a.source === 'wallet-discovery' && a.support === 'unsupported'), [inventory]);

  // Market data: always for the "also in your wallet" tokens (they have no catalog price); for everything once Intelligence is opened.
  const marketAssets = useMemo(() => [...extras, ...(intelOpened ? inventory.filter((a) => !extras.includes(a)) : [])].slice(0, 60).map((a) => ({ network: a.network, contract: a.contract })), [extras, inventory, intelOpened]);
  const marketKey = marketAssets.map((a) => assetKey(a.network, a.contract)).sort().join(',');
  useEffect(() => {
    if (!connected || scanning || marketAssets.length === 0) return;
    let off = false; let tries = 0; let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      setMarketBusy(true);
      try {
        const r = await api.intelMarket(marketAssets);
        if (off) return;
        setMarket((m) => ({ ...m, ...r.market }));
        // The server spreads CoinGecko calls out: anything it had no time for comes back "pending", so ask again shortly.
        if (Object.values(r.market).some((x) => x.status === 'pending') && ++tries < 6) timer = setTimeout(load, 12_000);
      } catch { /* the rows say "unavailable"; nothing else depends on this */ } finally { if (!off) setMarketBusy(false); }
    };
    void load();
    return () => { off = true; if (timer) clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, scanning, marketKey]);
  const extraRows = useMemo(() => buildRows({ inventory: extras, market, marketLoading: marketBusy, routes: {}, spendUsd: 100, now: Date.now() }), [extras, market, marketBusy]);
  const pricedExtras = useMemo(() => extraRows.filter((r) => r.valueUsd !== null && (!settings.hideSmall || r.valueUsd >= SMALL_BALANCE_USD)).sort((a, b) => (b.valueUsd as number) - (a.valueUsd as number)), [extraRows, settings.hideSmall]);
  const unpricedExtras = useMemo(() => extraRows.filter((r) => r.valueUsd === null), [extraRows]);
  const extrasValue = extraRows.reduce((sum, r) => sum + (r.valueUsd ?? 0), 0);

  // One saved point per finished scan, and only when every balance was read: a failed read must never look like a drop in value.
  const total = totalUsd(holdings);
  useEffect(() => {
    if (!connected || scanning || progress.total === 0 || failed > 0 || recorded.current === run.current) return;
    recorded.current = run.current;
    setHistory((h) => { const next = addSnapshot(h, Date.now(), total); savePortfolioHistory(walletKey, next); return next; });
  }, [connected, scanning, progress.total, failed, total, walletKey]);

  // Real price history (symbols only go to the server). Asked once per set of held tokens, after the scan finishes.
  const symKey = useMemo(() => [...new Set(holdings.filter((h) => h.value !== null).map((h) => h.target.symbol.toUpperCase()))].sort().slice(0, 60).join(','), [holdings]);
  useEffect(() => {
    if (!connected || scanning || !symKey) return;
    let off = false; let tries = 0; let timer: ReturnType<typeof setTimeout> | undefined;
    setHistState((st) => (st === 'ready' ? st : 'loading')); // a refresh keeps the chart that is already showing
    // The server spaces its CoinGecko calls out, so an empty answer is retried a few times before giving up.
    const retry = (why: string | null) => { if (off) return; setHistError(why); if (++tries < 4) timer = setTimeout(load, 12_000); else setHistState('unavailable'); };
    const load = () => {
      api.priceHistory(symKey.split(',')).then((r) => {
        if (off) return;
        if (Object.keys(r.series).length > 0) { setSeries(r.series); setHistError(null); setHistState('ready'); } else retry(r.error ?? 'CoinGecko has no price history for these tokens yet');
      }).catch((e) => retry(errorMessage(e)));
    };
    load();
    return () => { off = true; if (timer) clearTimeout(timer); };
  }, [connected, scanning, symKey, histTry]);

  const priceChange = useMemo(() => priceHistoryChange(holdings, series, range, Date.now()), [holdings, series, range]);
  const savedChange = useMemo(() => dailyChange(history, Date.now(), total), [history, total]);
  const change = priceChange ?? savedChange;
  const fmt = change ? formatChange(change, money) : null;
  // Cards beside the total: both read the same real price history, so deposits and withdrawals never count as gains or losses.
  const change24 = useMemo(() => priceHistoryChange(holdings, series, '24h', Date.now()) ?? savedChange, [holdings, series, savedChange]);
  const change7 = useMemo(() => priceHistoryChange(holdings, series, '7d', Date.now()), [holdings, series]);
  const visibleTotal = totalUsd(visible);
  const pricedCount = holdings.filter((h) => h.value !== null).length;
  const networkCount = new Set(holdings.map((h) => h.target.blockchain)).size;
  const breakdown = useMemo(() => {
    const m = new Map<string, { chain: string; count: number; value: number }>();
    for (const h of visible) {
      const e = m.get(h.target.blockchain) ?? { chain: h.target.blockchain, count: 0, value: 0 };
      e.count += 1; e.value += h.value ?? 0; m.set(h.target.blockchain, e);
    }
    const sum = [...m.values()].reduce((a, e) => a + e.value, 0);
    return [...m.values()].sort((a, b) => b.value - a.value).map((e) => ({ ...e, pct: sum > 0 ? (e.value / sum) * 100 : 0 }));
  }, [visible]);

  let body;
  if (!connected) {
    body = (
      <div className="empty-state">
        <Icon name="wallet" size={24} />
        <p>Connect a wallet to see everything it holds.</p>
        <button className="btn" onClick={w.openWalletModal}>Connect wallet</button>
      </div>
    );
  } else if (loadErr) {
    body = <p className="inline-error">{loadErr}</p>;
  } else if (chains.length === 0 || (scanning && holdings.length === 0)) {
    body = <Skeleton w="100%" h="160px" />;
  } else if (holdings.length === 0) {
    body = (
      <div className="empty-state">
        <Icon name="wallet" size={24} />
        <p>No tokens found in the connected wallets.</p>
      </div>
    );
  } else {
    body = (
      <>
        {heldChains.length > 1 && (
          <div className="filter-row" role="group" aria-label="Filter by network">
            <button type="button" className="filter-chip" aria-pressed={chainFilter === 'all'} onClick={() => setChainFilter('all')}>All networks</button>
            {heldChains.map((c) => (
              <button key={c} type="button" className="filter-chip" aria-pressed={chainFilter === c} onClick={() => setChainFilter(c)}>
                <ChainIcon chain={c} small />{chainLabel(c)}
              </button>
            ))}
          </div>
        )}
        <div className="pf-table-head"><h2>Token holdings</h2><p className="muted small">Every token found in the connected wallets, including ones SpendX cannot route.</p></div>
        <div className="activity-table pf-table">
          <div className="pf-head"><span>Asset</span><span>Balance</span><span>Price</span><span>24h</span><span>Value</span><span>Allocation</span></div>
          {shown.map((h) => {
            const ch = tokenChange24(series, h.target.symbol);
            const alloc = h.value !== null && visibleTotal > 0 ? (h.value / visibleTotal) * 100 : null;
            return (
              <div className="pf-row" key={`${h.target.assetId}|${h.target.address}`}>
                <div className="table-route">
                  <TokenIcon symbol={h.target.symbol} chain={h.target.blockchain} small plain={h.target.duplicateSymbol} />
                  <span className="pf-asset"><span>{tokenOptionLabel({ ...h.target, contractAddress: h.target.contractAddress ?? null })}</span><small className="muted">{chainLabel(h.target.blockchain)}</small></span>
                </div>
                <span data-label="Balance">{hide ? HIDDEN : formatAmount(h.amount)}</span>
                <span data-label="Price">{formatTokenPrice(h.target.price) || '–'}</span>
                <span data-label="24h" className={ch === null ? 'muted' : ch >= 0 ? 'ok-text' : 'bad-text'}>{ch === null ? '–' : `${ch > 0 ? '+' : ''}${ch.toFixed(1)}%`}</span>
                <strong data-label="Value">{h.value === null ? '–' : shownMoney(h.value)}</strong>
                <span className="pf-alloc" data-label="Allocation">
                  {alloc === null ? <span className="muted">–</span> : <><i className="pf-bar"><b style={{ width: `${Math.max(2, Math.min(100, alloc))}%` }} /></i><span>{alloc.toFixed(0)}%</span></>}
                </span>
              </div>
            );
          })}
        </div>
        {extraRows.length > 0 && (
          <section className="extras" aria-label="Other tokens in your wallet">
            <h2>Also in your wallet</h2>
            <p className="muted small">Found by scanning your Solana wallet. SpendX does not support these, so they can’t be used for payments or swaps{extrasValue > 0 && !hide ? <> and are <strong>not included in the total above</strong> (about {money(extrasValue)})</> : null}.</p>
            <div className="activity-table">
              <div className="holding-head"><span>Token</span><span>Balance</span><span>Value</span></div>
              {pricedExtras.map((r) => <ExtraRow key={r.asset.key} r={r} hide={hide} shownMoney={shownMoney} />)}
              {pricedExtras.length === 0 && !marketBusy && <p className="muted small" style={{ padding: 'var(--s4) var(--s5)' }}>None of them has a trustworthy price.</p>}
            </div>
            {unpricedExtras.length > 0 && (
              <details className="extras-more">
                <summary>{unpricedExtras.length} more {unpricedExtras.length === 1 ? 'token' : 'tokens'} with no trustworthy price</summary>
                <p className="muted small">Often airdropped or spam tokens. Names and logos on these come from the token itself and can imitate real tokens, so check the address before trusting one.</p>
                <div className="activity-table">
                  {unpricedExtras.map((r) => <ExtraRow key={r.asset.key} r={r} hide={hide} shownMoney={shownMoney} />)}
                </div>
              </details>
            )}
          </section>
        )}
        {disc && 'error' in disc && <p className="muted small" style={{ marginTop: 'var(--s3)' }}>Could not scan your Solana wallet for other tokens ({disc.error}). Only tokens SpendX supports are shown.</p>}
        {discovered && discovered.notes.length > 0 && <p className="muted small" style={{ marginTop: 'var(--s3)' }}>{discovered.notes.join(' ')} This list may not be everything the wallet holds.</p>}
        {smallHidden > 0 && <p className="muted small" style={{ marginTop: 'var(--s3)' }}>{smallHidden} small {smallHidden === 1 ? 'balance' : 'balances'} hidden (under ${SMALL_BALANCE_USD}). Change this in Settings.</p>}
        {unpriced && <p className="muted small" style={{ marginTop: 'var(--s3)' }}>Tokens with no listed price show “–” and are left out of the total.</p>}
        {!!nearAddr && <p className="muted small" style={{ marginTop: 'var(--s3)' }}>NEAR shows tokens only; the native NEAR balance is not included.</p>}
      </>
    );
  }

  const goIntel = () => { setTab('intelligence'); setIntelOpened(true); };
  const range7Fmt = change7 ? formatChange(change7, money) : null;
  const change24Fmt = change24 ? formatChange(change24, money) : null;
  const statCard = (label: string, c: typeof change7, f: ReturnType<typeof formatChange> | null) => (
    <div className={`pf-card pf-stat ${f?.sign ?? ''}`}>
      <span className="pf-label">{label}</span>
      <strong className="pf-stat-amount">{!c || !f ? '–' : hide ? HIDDEN : f.abs}</strong>
      {c && f ? <span className={`pf-pill ${f.sign}`}>{f.sign === 'down' ? '↘' : '↗'} {f.pct}</span> : <span className="pf-sub">{scanning || histState === 'loading' ? 'Loading price history…' : histState === 'ready' ? 'Not enough price history' : 'Price history unavailable'}</span>}
    </div>
  );

  return (
    <>
      <section className="page-head">
        {tab === 'intelligence' && connected
          ? <h1>Portfolio intelligence</h1>
          : <h1>Portfolio</h1>}
      </section>
      {connected && (
        <div className="seg portfolio-tabs" role="group" aria-label="Portfolio view">
          <button type="button" aria-pressed={tab === 'holdings'} onClick={() => setTab('holdings')}>Overview</button>
          <button type="button" aria-pressed={tab === 'intelligence'} onClick={goIntel}><Icon name="sparkle" size={15} /> Intelligence</button>
        </div>
      )}
      {connected && tab === 'holdings' && (
        <div className="pf-stats">
          <div className={`pf-card pf-total ${fmt?.sign ?? ''}`}>
            <span className="pf-label">Total portfolio value</span>
            <strong className="pf-amount">{scanning && holdings.length === 0 ? <Skeleton w="220px" h="52px" /> : shownMoney(total)}</strong>
            <span className="pf-sub">
              {holdings.length === 0 ? (scanning ? 'Reading your wallets…' : 'No tokens found')
                : `${pricedCount} priced ${pricedCount === 1 ? 'asset' : 'assets'} across ${networkCount} ${networkCount === 1 ? 'network' : 'networks'}${pricedCount < holdings.length ? `, plus ${holdings.length - pricedCount} without a price` : ''}`}
            </span>
          </div>
          {statCard('24-hour change', change24, change24Fmt)}
          {statCard('7-day change', change7, range7Fmt)}
        </div>
      )}
      {connected && tab === 'holdings' && (
        <div className="pf-mid">
          <div className={`pf-card pf-chart ${fmt?.sign ?? ''}`}>
            <div className="pf-chart-head">
              <div><h2>Portfolio value</h2><p className="muted small">{priceChange ? 'Today’s balances at each hour’s price' : 'Your total at each refresh on this browser'}</p></div>
              <div className="balance-actions">
                {priceChange && (
                  <div className="range-toggle" role="group" aria-label="Chart period">
                    {(['24h', '7d'] as const).map((r) => (
                      <button key={r} type="button" aria-pressed={range === r} onClick={() => setRange(r)}>{r === '24h' ? '24H' : '7D'}</button>
                    ))}
                  </div>
                )}
                <button type="button" className="link small" onClick={scan} disabled={scanning}>{scanning ? `Scanning ${progress.done}/${progress.total}…` : 'Refresh'}</button>
              </div>
            </div>
            {change ? (
              <LineChart id="pf" fill points={change.points} formatValue={(v) => (hide ? HIDDEN : money(v))} ariaLabel={`Portfolio value over ${priceChange ? (range === '24h' ? 'the last 24 hours' : 'the last 7 days') : 'your recent refreshes'}. Move over the chart to read the value at each point.`} />
            ) : (
              <div className="pf-chart-empty">
                <Icon name="bars" size={26} />
                <strong>{scanning || histState === 'loading' ? 'Loading the price chart…' : 'No chart yet'}</strong>
                <p className="muted small">{scanning || histState === 'loading' ? 'Fetching the last 7 days of prices for the tokens you hold.' : histState === 'ready' ? 'CoinGecko has price history for only part of your tokens (we need at least 60% of your value), so no chart is drawn rather than guessing. Your own readings will draw one after a couple of refreshes.' : 'Price history could not be loaded just now. Your own readings will draw a chart after a couple of refreshes.'}</p>
                {!scanning && histState === 'unavailable' && histError && <p className="warn small">{histError}</p>}
                {!scanning && histState === 'unavailable' && <button type="button" className="btn" onClick={() => setHistTry((n) => n + 1)}>Try again</button>}
              </div>
            )}
            <p className="muted small cg-note">Hourly prices: <CoinGeckoCredit /></p>
          </div>
          <div className="pf-side">
            <div className="pf-card pf-intel">
              <span className="pf-eyebrow"><Icon name="sparkle" size={14} /> Intelligence</span>
              <h2>Spendability score</h2>
              <p className="muted small">See which of your tokens SpendX can route, what each one costs to spend and how reliable its market is.</p>
              <button type="button" className="cta" onClick={goIntel}>See what you can spend <Icon name="arrow" size={16} /></button>
            </div>
            <div className="pf-card pf-net">
              <h2>Network breakdown</h2>
              <p className="muted small">Where your value sits</p>
              {breakdown.length === 0 ? <p className="muted small">Nothing to show yet.</p> : (
                <ul>
                  {breakdown.slice(0, 5).map((b) => (
                    <li key={b.chain}>
                      <div className="pf-net-row"><span className="table-route"><ChainIcon chain={b.chain} small />{chainLabel(b.chain)}</span><strong>{hide ? HIDDEN : money(b.value)}</strong></div>
                      <div className="pf-net-sub"><i className="pf-bar"><b style={{ width: `${Math.max(2, b.pct)}%` }} /></i><small className="muted">{b.count} {b.count === 1 ? 'asset' : 'assets'} · {b.pct.toFixed(0)}%</small></div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}
      {tab === 'holdings' && body}
      {connected && intelOpened && (
        <div hidden={tab !== 'intelligence'}>
          <PortfolioIntelligence
            inventory={inventory} market={market} marketBusy={marketBusy} scanning={scanning} catalogMissing={chains.length === 0}
            coverageNotes={discovered?.notes ?? []} discoveryError={disc && 'error' in disc ? disc.error : null} svmAddress={svmAddr}
          />
        </div>
      )}
    </>
  );
}

/** Percent move of one token over the last 24 hours, from the hourly series. Null when there is no usable history. */
function tokenChange24(series: Record<string, number[]>, symbol: string): number | null {
  const s = series[symbol.toUpperCase()];
  if (!s || s.length < 25) return null;
  const prev = s[s.length - 25], last = s[s.length - 1];
  return prev > 0 && last > 0 ? (last / prev - 1) * 100 : null;
}

function ExtraRow({ r, hide, shownMoney }: { r: IntelRow; hide: boolean; shownMoney: (usd: number) => string }) {
  return (
    <div className="holding-row">
      <div className="table-route">
        {r.icon ? <span className="token-icon has-img small" aria-hidden="true"><img src={r.icon} alt="" draggable={false} referrerPolicy="no-referrer" /></span> : <TokenIcon symbol={r.symbol.slice(0, 2)} chain={r.asset.network} small plain />}
        <span>{r.title}</span>
        {!r.verified && <span className="badge warn" title="Not listed on CoinGecko: its name and logo come from the token itself">Unverified</span>}
        <small className="muted">{chainLabel(r.asset.network)}{r.asset.contract ? ` · ${r.asset.contract.slice(0, 4)}…${r.asset.contract.slice(-4)}` : ''}</small>
      </div>
      <strong>{hide ? HIDDEN : formatAmount(r.asset.amount)}</strong>
      <span title={r.priceIgnored ? 'Price ignored: too little liquidity to trust' : undefined}>{r.valueUsd === null ? (r.marketState === 'loading' ? '…' : '–') : shownMoney(r.valueUsd)}</span>
    </div>
  );
}
