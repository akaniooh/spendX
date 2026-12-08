import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api.ts';
import type { AttemptView, CatalogChain } from '../lib/types.ts';
import { bestRewardPreview, campaignText, STATE_LABEL, STATE_TONE, STATUS_LABEL } from '../lib/invoice.ts';
import type { InvoiceView } from '../lib/invoice.ts';
import { readBalances } from '../lib/balances.ts';
import { portfolioTargets } from '../lib/portfolio.ts';
import { evmChainFor } from '../lib/chains.ts';
import { chainLabel, formatDuration, formatUsd, shortAddr } from '../lib/labels.ts';
import { errorMessage } from '../lib/errors.ts';
import { executeDeposit } from '../lib/execute.ts';
import { saveHistory } from '../lib/history.ts';
import { secondsLeft, useNow } from '../lib/hooks.ts';
import { toBaseUnits } from '../../../shared/src/amounts.ts';
import { parseUsdToCents } from '../../../shared/src/invoice.ts';
import { familyOf } from '../../../shared/src/chains.ts';
import type { Token } from '../../../shared/src/types.ts';
import { useWallets } from '../wallets/WalletContext.tsx';
import { ChainIcon, Icon, Skeleton, TokenIcon } from '../components/Icon.tsx';
import { CoinGeckoCredit } from '../components/CoinGeckoCredit.tsx';
import { Countdown } from '../components/Countdown.tsx';
import { FundingProgress } from '../components/FundingProgress.tsx';
import { ReviewModal } from '../components/ReviewModal.tsx';
import { ShareLink } from '../components/ShareLink.tsx';
import { BackLink } from '../components/BackLink.tsx';

type Solved = Awaited<ReturnType<typeof api.invoiceRoutes>>;
type RouteRow = Solved['routes'][number];
interface Held { assetId: string; amount: string; payer: string; family: 'evm' | 'svm' | 'near' }

// Where Back goes when the invoice was opened directly (shared link, fresh tab).
const BACK_FALLBACK = '#/payments';
const PRESETS = [10, 25, 50, 100];
const MAX_CANDIDATES = 12;

export function InvoiceCheckout({ slug }: { slug: string }) {
  const w = useWallets();
  const now = useNow();
  const [inv, setInv] = useState<InvoiceView | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [chains, setChains] = useState<CatalogChain[]>([]);
  const [amount, setAmount] = useState('');
  const [scanning, setScanning] = useState(false);
  const [solved, setSolved] = useState<Solved | null>(null);
  const [held, setHeld] = useState<Held[]>([]);
  const [pick, setPick] = useState<string | null>(null);
  const [solveErr, setSolveErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<'reserve' | 'send' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState<AttemptView | null>(null);
  const [reserved, setReserved] = useState<{ requestSlug: string; payer: string; amount: string; settle: string } | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const load = useCallback(async () => {
    try { const r = await api.invoice(slug); if (alive.current) { setInv(r.invoice); setLoadErr(null); } }
    catch (e) { if (alive.current) setLoadErr(errorMessage(e)); }
  }, [slug]);
  useEffect(() => { void load(); const t = setInterval(load, 5000); return () => clearInterval(t); }, [load]);
  useEffect(() => { api.catalog().then((c) => { if (alive.current) setChains(c.chains); }).catch(() => { /* the solver reports this itself */ }); }, []);

  const mine = useMemo(() => new Set([w.evm?.address, w.svm?.address, w.near?.address].filter(Boolean).map((a) => (a as string).toLowerCase())), [w.evm?.address, w.svm?.address, w.near?.address]);
  const tokenOf = useCallback((assetId: string): Token | null => {
    for (const c of chains) { const t = c.tokens.find((x) => x.assetId === assetId); if (t) return { assetId: t.assetId, symbol: t.symbol, decimals: t.decimals, blockchain: c.blockchain, contractAddress: t.contractAddress }; }
    return null;
  }, [chains]);

  // The amount is validated here for a friendlier message; the server decides everything that matters.
  let cents: number | null = null; let amountErr: string | null = null;
  if (amount) { try { cents = parseUsdToCents(amount); } catch (e) { amountErr = (e as Error).message; } }
  const available = inv ? Math.round(Number(inv.progress.availableUsd) * 100) : 0;
  if (cents !== null && inv) {
    if (!inv.allowGroup && cents !== Math.round(Number(inv.progress.totalUsd) * 100)) amountErr = `This invoice must be paid in full: $${inv.progress.totalUsd}`;
    else if (cents > available) amountErr = available > 0 ? `Only $${inv.progress.availableUsd} is still open` : 'Nothing is open right now';
    else if (cents < 100 && cents !== available) amountErr = 'The smallest contribution is $1.00, unless you are paying the last of the balance';
  }
  const usable = !!inv && inv.progress.canContribute && cents !== null && !amountErr;
  useEffect(() => { setSolved(null); setPick(null); setSolveErr(null); }, [amount]);

  async function findRoutes() {
    if (!inv || cents === null) return;
    setScanning(true); setSolveErr(null); setSolved(null); setPick(null);
    try {
      const targets = portfolioTargets(chains, w.adapterFor, (b) => evmChainFor(b)?.nativeCurrency).filter((t) => t.price !== null && t.address);
      if (targets.length === 0) throw new Error('Connect a wallet first, so SpendX can see what you can pay with.');
      const rows = await readBalances(targets, w.adapterFor, { concurrency: 6 });
      const usd = cents / 100;
      const list: (Held & { value: number })[] = [];
      targets.forEach((t, i) => {
        const r = rows[i];
        if (!r || r.status !== 'ok' || !t.address || !t.price) return;
        const value = Number(r.amount) * t.price;
        const family = familyOf(t.blockchain);
        if (family === 'other') return; // SpendX has no wallet for this network
        if (value >= usd * 0.9) list.push({ assetId: t.assetId, amount: r.amount, payer: t.address, family, value });
      });
      if (list.length === 0) throw new Error(`None of your connected wallets holds a supported token worth about $${amount}.`);
      // Smaller sufficient balances first: it keeps larger holdings out of the way and covers more different assets.
      const top = list.sort((a, b) => a.value - b.value).slice(0, MAX_CANDIDATES);
      setHeld(top);
      const res = await api.invoiceRoutes(slug, { amountUsd: amount, candidates: top.map((c) => ({ assetId: c.assetId, payerAddress: c.payer })) });
      if (!alive.current) return;
      setSolved(res);
      setPick(res.recommendedAssetId);
    } catch (e) { if (alive.current) setSolveErr(errorMessage(e)); } finally { if (alive.current) setScanning(false); }
  }

  const rewardFor = (r: RouteRow) => (inv && cents !== null ? bestRewardPreview(inv.campaigns, { sourceAssetId: r.assetId, sourceBlockchain: r.blockchain, amountCents: cents, nowMs: now }) : null);
  const enough = (r: RouteRow) => {
    const h = held.find((x) => x.assetId === r.assetId);
    if (!h || !r.quote) return false;
    try { return toBaseUnits(h.amount, r.decimals) >= toBaseUnits(r.quote.amountInFormatted, r.decimals); } catch { return false; }
  };
  const chosen = solved?.routes.find((r) => r.assetId === pick && r.ok) ?? null;
  const chosenHeld = chosen ? held.find((h) => h.assetId === chosen.assetId) ?? null : null;

  async function lockQuote(requestSlug: string, assetId: string, payer: string) {
    const a = await api.createAttempt(requestSlug, { originAssetId: assetId, payerAddress: payer });
    if (!alive.current) return;
    setAttempt(a);
    saveHistory({ attemptId: a.id, slug: requestSlug, label: `Group invoice: ${inv?.title ?? ''}`.slice(0, 80), kind: 'payment', fromChain: a.origin.blockchain, fromSymbol: a.origin.symbol, toChain: inv?.settlement.blockchain ?? '', toSymbol: inv?.settlement.symbol ?? '', amountIn: a.deposit.amountFormatted, payer });
  }

  async function contribute() {
    if (!inv || !chosen || !chosenHeld || cents === null) return;
    setBusy('reserve'); setError(null);
    try {
      // The reserved share does not depend on which token pays, so a retry or a change of token reuses it (same amount, same wallet).
      let rs = reserved && reserved.amount === amount && reserved.payer === chosenHeld.payer ? reserved : null;
      if (!rs) {
        const r = await api.contribute(slug, { amountUsd: amount, contributorAddress: chosenHeld.payer, contributorFamily: chosenHeld.family });
        rs = { requestSlug: r.requestSlug, payer: chosenHeld.payer, amount, settle: solved?.settlementAmountFormatted ?? '' };
        setReserved(rs); setInv(r.invoice);
      }
      await lockQuote(rs.requestSlug, chosen.assetId, rs.payer);
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(null); }
  }

  async function approve() {
    if (!attempt) return;
    const t = tokenOf(attempt.origin.assetId);
    const adapter = t ? w.adapterFor(familyOf(t.blockchain)) : null;
    if (!t || !adapter) { setError('Reconnect the wallet you are paying from.'); return; }
    setBusy('send'); setError(null);
    try {
      await executeDeposit({ attempt, adapter, token: t, api });
      setSent(attempt.id); setAttempt(null); setReserved(null); setAmount(''); setSolved(null); void load();
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(null); }
  }
  async function cancel() {
    if (attempt) { try { await api.cancel(attempt.id); } catch { /* may already be closed */ } }
    setAttempt(null); setReserved(null); void load();
  }

  if (loadErr && !inv) return <><BackLink fallback={BACK_FALLBACK} /><section className="page-head"><h1>Invoice unavailable</h1><p className="inline-error">{loadErr}</p></section></>;
  if (!inv) return <><BackLink fallback={BACK_FALLBACK} /><section className="page-head"><h1><Skeleton w="260px" h="40px" /></h1></section></>;

  const url = `${window.location.origin}/#/invoice/${inv.slug}`;
  const open = inv.progress.canContribute;
  const left = attempt ? secondsLeft(attempt.deposit.deadline, now) : 0;
  const liveCampaigns = inv.campaigns.filter((c) => c.live);
  const nameOf = (id: string) => tokenOf(id)?.symbol;

  return (
    <>
      <BackLink fallback={BACK_FALLBACK} />
      <section className="page-head inv-head">
        <h1 className="inv-title">{inv.title}</h1>
        <p className="inv-amount" aria-label={`Invoice total ${inv.progress.totalUsd} ${inv.settlement.symbol}`}>
          <TokenIcon symbol={inv.settlement.symbol} chain={inv.settlement.blockchain} />
          <b>{inv.progress.totalUsd}</b>
          <span className="inv-unit">{inv.settlement.symbol}</span>
        </p>
        {inv.description && <p className="inv-desc">{inv.description}</p>}
      </section>

      <section className="column inv-col">
        <div className="swap-card inv-summary">
          <div className="row between" style={{ padding: 'var(--s4) var(--s5) 0' }}>
            <span className={`badge ${inv.status === 'completed' ? 'ok' : inv.status === 'open' ? '' : 'bad'}`}>{STATUS_LABEL[inv.status]}</span>
            {inv.expiresAt && inv.status === 'open' && <span className="muted small"><Countdown until={inv.expiresAt} /></span>}
          </div>
          <div style={{ padding: 'var(--s4) var(--s5)' }}>
            <FundingProgress p={inv.progress} />
            <p className="muted small" style={{ marginTop: 'var(--s3)' }}>
              The merchant receives <strong>{inv.settlement.symbol}</strong> on {chainLabel(inv.settlement.blockchain)} at <span className="mono" title={inv.settlement.recipient}>{shortAddr(inv.settlement.recipient, 8, 6)}</span>. Each contribution is paid straight to that address; SpendX never holds the money.
            </p>
            {inv.status === 'completed' && inv.settled && <p className="ok-text small">Paid in full: ${inv.settled.usd} delivered across {inv.settled.contributions} {inv.settled.contributions === 1 ? 'payment' : 'payments'}.</p>}
            {inv.status === 'partially_funded' && <p className="warn small">This invoice expired with ${inv.progress.confirmedUsd} of ${inv.progress.totalUsd} funded. Confirmed payments already reached the merchant. Payments still processing may yet arrive.</p>}
            {inv.status === 'expired' && <p className="warn small">This invoice expired before anyone paid. Ask the merchant for a new link.</p>}
            {inv.status === 'cancelled' && <p className="warn small">The merchant cancelled this invoice. Payments already on their way still complete.</p>}
            {Number(inv.progress.overpaidUsd) > 0 && <p className="warn small">${inv.progress.overpaidUsd} more than the total was delivered. The merchant has been asked to refund the difference.</p>}
          </div>
        </div>

        {liveCampaigns.length > 0 && (
          <div className="swap-card inv-offers">
            <div className="card-bar"><h2>Offers from the merchant</h2></div>
            <ul className="inv-list">
              {liveCampaigns.map((c) => <li key={c.id}>{campaignText(c, nameOf)}<span className="muted small"> · ${c.remainingBudgetUsd} of the reward budget left{c.expiresAt ? <> · <Countdown until={c.expiresAt} prefix="ends in" /></> : null}</span></li>)}
            </ul>
            <p className="muted small" style={{ padding: '0 var(--s5) var(--s4)' }}>Rewards are offered by the merchant and recorded as an amount they owe once your payment is confirmed. SpendX does not hold or send them, and an offer ends when its budget runs out.</p>
          </div>
        )}

        {open ? (
          <div className="swap-card inv-pay">
            <div className="card-bar"><h2>Contribute</h2></div>
            <div style={{ padding: 'var(--s4) var(--s5)' }} className="stack">
              <label className="eyebrow" htmlFor="inv-amount">Your share (USD)</label>
              <div className="m-box m-amount"><div className="m-amount-row"><input id="inv-amount" inputMode="decimal" placeholder={inv.allowGroup ? '25.00' : inv.progress.totalUsd} value={amount} onChange={(e) => setAmount(e.target.value.trim())} /><span className="token-select static"><TokenIcon symbol="USDC" chain={inv.settlement.blockchain} small /><strong>USDC</strong></span></div></div>
              <div className="row" style={{ gap: 'var(--s2)', flexWrap: 'wrap' }}>
                {inv.allowGroup && PRESETS.filter((n) => n * 100 < available).map((n) => <button key={n} type="button" className="filter-chip" onClick={() => setAmount(String(n))}>${n}</button>)}
                <button type="button" className="filter-chip" onClick={() => setAmount(inv.progress.availableUsd)}>{inv.allowGroup ? `The rest ($${inv.progress.availableUsd})` : `Pay in full ($${inv.progress.availableUsd})`}</button>
              </div>
              {amountErr && <p className="inline-error">{amountErr}</p>}
              {Number(inv.progress.inProgressUsd) > 0 && <p className="muted small">${inv.progress.inProgressUsd} is already being paid by others. If a payment fails, that share opens up again.</p>}

              {!w.evm && !w.svm && !w.near ? (
                <button className="cta" onClick={w.openWalletModal}>Connect wallet<Icon name="wallet" /></button>
              ) : (
                <button className="cta" disabled={!usable || scanning} onClick={findRoutes}>{scanning ? 'Finding your best route…' : solved ? 'Search again' : 'Find my best way to pay'}{!scanning && <Icon name="arrow" />}</button>
              )}
              {solveErr && <p className="inline-error">{solveErr}</p>}
            </div>

            {solved && (
              <div className="inv-routes" style={{ padding: '0 var(--s5) var(--s4)' }}>
                <span className="eyebrow">Ways to pay ${solved.amountUsd}</span>
                <p className="muted small">{solved.quoteNote} Prices from CoinGecko are shown for comparison only: <CoinGeckoCredit />.</p>
                {solved.routes.filter((r) => r.ok).map((r) => {
                  const ok = enough(r); const rw = rewardFor(r);
                  const selected = pick === r.assetId;
                  return (
                    <button key={r.assetId} type="button" className={`inv-route${selected ? ' selected' : ''}`} disabled={!ok} aria-pressed={selected} onClick={() => setPick(r.assetId)}>
                      <span className="inv-route-main"><TokenIcon symbol={r.symbol} chain={r.blockchain} small /><strong>{r.symbol}</strong><span className="muted">on {chainLabel(r.blockchain)}</span>{r.assetId === solved.recommendedAssetId && <span className="badge ok">Lowest cost</span>}{rw && <span className="badge">+${rw.rewardUsd} back</span>}</span>
                      <span className="inv-route-nums">
                        <span>You pay about <b>{r.quote!.amountInFormatted} {r.symbol}</b> ({formatUsd(r.quote!.amountInUsd)})</span>
                        <span className="muted small">Est. cost {formatUsd(r.quote!.estimatedCostUsd)} · about {formatDuration(r.quote!.timeEstimateSeconds)}{r.coingecko?.valueUsd != null ? ` · CoinGecko estimate ${formatUsd(r.coingecko.valueUsd)}, not a quote` : ''}</span>
                        {!ok && <span className="warn small">Balance too low for this route</span>}
                      </span>
                    </button>
                  );
                })}
                {solved.routes.some((r) => !r.ok) && (
                  <details><summary className="muted small">{solved.routes.filter((r) => !r.ok).length} routes unavailable right now</summary>
                    <ul className="small muted">{solved.routes.filter((r) => !r.ok).map((r) => <li key={r.assetId}>{r.symbol} on {chainLabel(r.blockchain)}: {r.reason}</li>)}</ul>
                  </details>
                )}
                {!solved.routes.some((r) => r.ok) && <p className="inline-error">No route is available for your assets right now. Try a different amount, or connect another wallet.</p>}
                {chosen && (
                  <>
                    {(() => { const rw = rewardFor(chosen); return rw ? <p className="small ok-text">Eligible for {rw.campaign.label}: about ${rw.rewardUsd}, recorded as owed by the merchant once your payment is confirmed.</p> : liveCampaigns.length > 0 ? <p className="muted small">This choice does not qualify for the current offers.</p> : null; })()}
                    <button className="cta" disabled={busy !== null || !enough(chosen)} onClick={contribute}>{busy === 'reserve' ? 'Locking in your quote…' : `Contribute $${solved.amountUsd} with ${chosen.symbol}`}<Icon name="arrow" /></button>
                  </>
                )}
                {error && !attempt && <p className="inline-error">{error}</p>}
              </div>
            )}
          </div>
        ) : null}

        {sent && (
          <div className="swap-card inv-sent">
            <p style={{ padding: 'var(--s4) var(--s5)' }}>Payment sent. It counts toward the invoice once it is confirmed on the merchant&apos;s side, which usually takes a minute or two. <a className="link" href={`#/attempt/${sent}`}>Track this payment</a></p>
          </div>
        )}

        <div className="swap-card inv-activity">
          <div className="card-bar"><h2>Contributions</h2></div>
          {inv.contributions.length === 0 ? <p className="muted" style={{ padding: 'var(--s4) var(--s5)' }}>No contributions yet. Be the first.</p> : (
            <ul className="inv-list">
              {[...inv.contributions].reverse().map((c) => (
                <li key={c.id} className="inv-contrib">
                  <span className="inv-contrib-main">
                    <strong>${c.amountUsd}</strong>
                    <span className="muted small">{mine.has(c.contributor.toLowerCase()) ? 'You' : shortAddr(c.contributor, 6, 4)}{c.source ? ` · ${c.source.amountFormatted} ${c.source.symbol} on ${chainLabel(c.source.blockchain)}` : ''}</span>
                  </span>
                  <span className="inv-contrib-end">
                    {c.reward && <span className="badge" title="Recorded as owed by the merchant. Not a SpendX payment.">{c.reward.status === 'paid' ? `Reward paid $${c.reward.amountUsd}` : `Reward pending $${c.reward.amountUsd}`}</span>}
                    <span className={`badge ${STATE_TONE[c.state]}`}>{STATE_LABEL[c.state]}</span>
                    {c.state === 'confirmed' && c.delivery === 'reported' && <span className="muted small" title="Delivery is reported by NEAR Intents; SpendX could not check this network itself.">reported</span>}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p className="muted small" style={{ padding: '0 var(--s5) var(--s4)' }}>Only confirmed payments count toward the total. Cross-chain payments are separate: one can fail or be refunded without affecting the others.</p>
        </div>

        <div className="swap-card inv-share">
          <div className="card-bar"><h2>Share this invoice</h2></div>
          <div style={{ padding: 'var(--s4) var(--s5)' }}><ShareLink url={url} text={`Chip in for "${inv.title}" with any supported crypto:`} /></div>
        </div>
        <p className="muted small" style={{ textAlign: 'center' }}><CoinGeckoCredit /> · Payments by NEAR Intents</p>
      </section>

      {attempt && reserved && (
        <ReviewModal
          label="You pay"
          title={`${attempt.deposit.amountFormatted} ${attempt.origin.symbol}`}
          fromChain={attempt.origin.blockchain}
          toChain={inv.settlement.blockchain}
          secondsLeft={left}
          busy={busy === 'send'}
          error={error}
          approveLabel="Approve in wallet"
          onApprove={approve}
          onCancel={cancel}
          lines={[
            ['Your contribution', `$${reserved.amount} toward "${inv.title}"`],
            ['Merchant receives', `${reserved.settle} ${inv.settlement.symbol}`],
            ['Recipient', <span className="mono">{shortAddr(inv.settlement.recipient, 8, 6)}</span>],
            ['Deposit address', <span className="mono">{shortAddr(attempt.deposit.address, 8, 6)}</span>],
            ['Refund address', <span className="mono">{shortAddr(attempt.payerAddress, 8, 6)}</span>],
            ['Quote valid for', left > 0 ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : 'Expired'],
          ]}
        />
      )}
    </>
  );
}
