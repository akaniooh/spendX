import { useCallback, useEffect, useState } from 'react';
import { useReturns, useTabActive } from '../components/TabPane.tsx';
import { api } from '../lib/api.ts';
import type { IncentiveInput } from '../lib/api.ts';
import type { CatalogChain, CatalogToken } from '../lib/types.ts';
import { campaignText, STATUS_LABEL } from '../lib/invoice.ts';
import type { InvoiceView } from '../lib/invoice.ts';
import { chainLabel, formatTokenPrice, shortAddr, tokenOptionLabel } from '../lib/labels.ts';
import { errorMessage } from '../lib/errors.ts';
import { validateAddress } from '../../../shared/src/addresses.ts';
import { useWallets } from '../wallets/WalletContext.tsx';
import { ChainIcon, Icon, Skeleton, TokenIcon } from '../components/Icon.tsx';
import { IconSelect } from '../components/IconSelect.tsx';
import { ShareLink } from '../components/ShareLink.tsx';
import { FundingProgress } from '../components/FundingProgress.tsx';
import { MerchantTabs } from '../components/MerchantTabs.tsx';
import { invoiceSlugFromInput } from '../lib/route.ts';

const linkFor = (slug: string) => `${window.location.origin}/#/invoice/${slug}`;
const EXPIRY: { label: string; minutes?: number }[] = [
  { label: 'No expiry' }, { label: '1 hour', minutes: 60 }, { label: '24 hours', minutes: 1440 }, { label: '7 days', minutes: 10080 }, { label: '30 days', minutes: 43200 },
];

// ---------- incentive sub-form (used when creating an invoice and when adding one later) ----------

export interface IncDraft { kind: 'percent_discount' | 'fixed_cashback'; percent: string; rewardUsd: string; chain: string; tokenId: string; minUsd: string; budgetUsd: string; expiry: number }
export const emptyIncentive = (): IncDraft => ({ kind: 'percent_discount', percent: '2', rewardUsd: '', chain: '', tokenId: '', minUsd: '', budgetUsd: '', expiry: 0 });

export function incentiveInput(d: IncDraft): IncentiveInput {
  return {
    kind: d.kind, percent: d.kind === 'percent_discount' ? d.percent : undefined, rewardUsd: d.kind === 'fixed_cashback' ? d.rewardUsd : undefined,
    eligibleAssetId: d.tokenId || undefined, minContributionUsd: d.minUsd || undefined, maxBudgetUsd: d.budgetUsd, expiresInMinutes: EXPIRY[d.expiry].minutes,
  };
}
export const incentiveReady = (d: IncDraft) => /^\d+(\.\d{1,2})?$/.test(d.budgetUsd) && Number(d.budgetUsd) > 0 && (d.kind === 'percent_discount' ? /^\d{1,2}(\.\d{1,2})?$/.test(d.percent) && Number(d.percent) > 0 : /^\d+(\.\d{1,2})?$/.test(d.rewardUsd) && Number(d.rewardUsd) > 0);

function IncentiveForm({ chains, d, set }: { chains: CatalogChain[]; d: IncDraft; set: (d: IncDraft) => void }) {
  const cur = chains.find((c) => c.blockchain === d.chain);
  return (
    <div className="m-box inc-form">
      <div className="row" style={{ gap: 'var(--s2)' }}>
        <button type="button" className="filter-chip" aria-pressed={d.kind === 'percent_discount'} onClick={() => set({ ...d, kind: 'percent_discount' })}>Percentage back</button>
        <button type="button" className="filter-chip" aria-pressed={d.kind === 'fixed_cashback'} onClick={() => set({ ...d, kind: 'fixed_cashback' })}>Fixed cashback</button>
      </div>
      <div className="inc-grid">
        {d.kind === 'percent_discount'
          ? <label>Reward (% of the contribution)<input inputMode="decimal" value={d.percent} onChange={(e) => set({ ...d, percent: e.target.value.trim() })} /></label>
          : <label>Reward per contribution (USD)<input inputMode="decimal" placeholder="5.00" value={d.rewardUsd} onChange={(e) => set({ ...d, rewardUsd: e.target.value.trim() })} /></label>}
        <label>Smallest eligible contribution (USD)<input inputMode="decimal" placeholder="0 = any" value={d.minUsd} onChange={(e) => set({ ...d, minUsd: e.target.value.trim() })} /></label>
        <label>Total reward budget (USD)<input inputMode="decimal" placeholder="20.00" value={d.budgetUsd} onChange={(e) => set({ ...d, budgetUsd: e.target.value.trim() })} /></label>
        <label>Offer ends
          <select value={d.expiry} onChange={(e) => set({ ...d, expiry: Number(e.target.value) })}>{EXPIRY.map((x, i) => <option key={x.label} value={i}>{x.label}</option>)}</select>
        </label>
      </div>
      <span className="eyebrow m-label">Eligible payment token (optional)</span>
      <div className="row" style={{ gap: 'var(--s2)', flexWrap: 'wrap' }}>
        <IconSelect className="chain-select-wrap" arrowSize={14} ariaLabel="Eligible network" value={d.chain} placeholder="Any network" placeholderIcon={<span className="chain-icon small empty">?</span>}
          options={[{ value: '', label: 'Any network', icon: <span className="chain-icon small empty">*</span> }, ...chains.map((c) => ({ value: c.blockchain, label: chainLabel(c.blockchain), icon: <ChainIcon chain={c.blockchain} small /> }))]}
          onChange={(v) => set({ ...d, chain: v, tokenId: '' })} />
        {cur && (
          <IconSelect className="token-select" ariaLabel="Eligible token" value={d.tokenId} placeholder="Any token" placeholderIcon={<span className="token-icon empty">?</span>}
            options={[{ value: '', label: 'Any token', icon: <span className="token-icon empty">*</span> }, ...cur.tokens.map((t) => ({ value: t.assetId, label: tokenOptionLabel(t), detail: formatTokenPrice(t.price) || undefined, icon: <TokenIcon symbol={t.symbol} chain={d.chain} small plain={t.duplicateSymbol} />, selectedIcon: <TokenIcon symbol={t.symbol} chain={d.chain} plain={t.duplicateSymbol} /> }))]}
            onChange={(v) => set({ ...d, tokenId: v })} />
        )}
      </div>
      <p className="muted small">Rewards are recorded as an amount you owe once a qualifying contribution is confirmed. SpendX does not hold or send them. You mark a reward paid after you transfer it.</p>
    </div>
  );
}

// ---------- create ----------

function CreateInvoice({ token, chains, onCreated }: { token: string; chains: CatalogChain[]; onCreated: (v: InvoiceView) => void }) {
  const w = useWallets();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [amount, setAmount] = useState('');
  const [chain, setChain] = useState('');
  const [tok, setTok] = useState<CatalogToken | null>(null);
  const [recipient, setRecipient] = useState('');
  const [ack, setAck] = useState(false);
  const [group, setGroup] = useState(true);
  const [expiry, setExpiry] = useState(0);
  const [incOn, setIncOn] = useState(false);
  const [inc, setInc] = useState<IncDraft>(emptyIncentive);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [created, setCreated] = useState<{ invoice: InvoiceView; incentiveError?: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const current = chains.find((c) => c.blockchain === chain);
  const check = chain && recipient ? validateAddress(chain, recipient) : null;
  const mine = chain ? (validateAddress(chain, w.evm?.address ?? '').status === 'valid' ? w.evm?.address : validateAddress(chain, w.svm?.address ?? '').status === 'valid' ? w.svm?.address : undefined) : undefined;
  const ready = title.trim().length > 0 && /^\d{1,7}(\.\d{1,2})?$/.test(amount) && Number(amount) > 0 && !!tok && !!check && check.status !== 'invalid' && (check.status === 'valid' || ack) && (!incOn || incentiveReady(inc));
  const url = created ? linkFor(created.invoice.slug) : null;

  async function submit() {
    if (!tok) return;
    setBusy(true); setErr(null);
    try {
      const r = await api.createInvoice(token, {
        title: title.trim(), description: description.trim() || undefined, amountUsd: amount, destAssetId: tok.assetId, recipient, allowGroup: group,
        expiresInMinutes: EXPIRY[expiry].minutes, acknowledgeUncheckedAddress: ack, incentive: incOn ? incentiveInput(inc) : undefined,
      });
      setCreated(r); setCopied(false); onCreated(r.invoice);
    } catch (e) { setErr(errorMessage(e)); } finally { setBusy(false); }
  }
  const copy = async () => { if (!url) return; try { await navigator.clipboard.writeText(url); setCopied(true); } catch { setCopied(false); } };

  return (
    <div className="m-grid">
      <div className="m-card">
        <div className="m-card-head"><span className="icon-tile"><Icon name="link" size={22} /></span><div><span className="eyebrow">New invoice</span><h2>Create group invoice</h2></div></div>

        <span className="eyebrow m-label">Title</span>
        <div className="m-box m-input"><input aria-label="Invoice title" maxLength={140} placeholder="Team dinner, March" value={title} onChange={(e) => { setTitle(e.target.value); setCreated(null); }} /></div>
        <span className="eyebrow m-label">Description (optional)</span>
        <div className="m-box m-input"><input aria-label="Description" maxLength={500} placeholder="What the money is for" value={description} onChange={(e) => { setDescription(e.target.value); setCreated(null); }} /></div>

        <span className="eyebrow m-label">Invoice amount (USD)</span>
        <div className="m-box m-amount"><div className="m-amount-row"><input inputMode="decimal" aria-label="Amount in USD" placeholder="200.00" value={amount} onChange={(e) => { setAmount(e.target.value.trim()); setCreated(null); }} /><span className="token-select static"><strong>USD</strong></span></div></div>

        <span className="eyebrow m-label">You receive (settlement token)</span>
        <div className="m-box m-amount">
          <div className="m-amount-row">
            <IconSelect className="token-select" alignRight ariaLabel="Settlement token" value={tok?.assetId ?? ''} disabled={!current}
              placeholder={current ? 'Select token' : 'Pick a network'} placeholderIcon={<span className="token-icon empty">?</span>}
              options={(current?.tokens ?? []).map((t) => ({ value: t.assetId, label: tokenOptionLabel(t), detail: formatTokenPrice(t.price) || undefined, icon: <TokenIcon symbol={t.symbol} chain={chain} small plain={t.duplicateSymbol} />, selectedIcon: <TokenIcon symbol={t.symbol} chain={chain} plain={t.duplicateSymbol} /> }))}
              onChange={(id) => { setTok(current?.tokens.find((t) => t.assetId === id) ?? null); setAck(false); setCreated(null); }} />
          </div>
          <div className="asset-bottom">
            <IconSelect className="chain-select-wrap" arrowSize={14} ariaLabel="Settle to network" value={chain} placeholder="Select network" placeholderIcon={<span className="chain-icon small empty">?</span>}
              options={chains.map((c) => ({ value: c.blockchain, label: chainLabel(c.blockchain), icon: <ChainIcon chain={c.blockchain} small /> }))}
              onChange={(v) => { setChain(v); setTok(null); setAck(false); setCreated(null); }} />
          </div>
        </div>
        {tok?.duplicateSymbol && <small className="warn m-note">Another token on this network shares the symbol {tok.symbol}. Check the contract before continuing.</small>}

        <span className="eyebrow m-label">Recipient address{chain ? ` on ${chainLabel(chain)}` : ''}</span>
        <div className="m-box m-input"><input aria-label="Recipient address" placeholder="Where every contribution should arrive" value={recipient} spellCheck={false} onChange={(e) => { setRecipient(e.target.value.trim()); setAck(false); setCreated(null); }} /></div>
        {mine && !recipient && <button type="button" className="link m-note" onClick={() => setRecipient(mine)}>Use my connected address ({shortAddr(mine)})</button>}
        {check?.status === 'invalid' && <small className="warn m-note">{check.reason}</small>}
        {check?.status === 'unchecked' && <small className="warn m-note">SpendX cannot validate {chainLabel(chain)} addresses yet. A wrong address means lost funds.<label className="check"><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> I have double-checked this address</label></small>}

        <div className="row" style={{ gap: 'var(--s4)', flexWrap: 'wrap', alignItems: 'center', marginTop: 'var(--s4)' }}>
          <label className="check"><input type="checkbox" checked={group} onChange={(e) => { setGroup(e.target.checked); setCreated(null); }} /> Allow group contributions</label>
          <label className="inc-expiry">Invoice expires
            <select value={expiry} onChange={(e) => { setExpiry(Number(e.target.value)); setCreated(null); }}>{EXPIRY.map((x, i) => <option key={x.label} value={i}>{x.label}</option>)}</select>
          </label>
        </div>
        {!group && <small className="muted m-note">One payer must cover the whole amount.</small>}

        <label className="check" style={{ marginTop: 'var(--s4)' }}><input type="checkbox" checked={incOn} onChange={(e) => { setIncOn(e.target.checked); setCreated(null); }} /> Add a payment incentive</label>
        {incOn && <IncentiveForm chains={chains} d={inc} set={setInc} />}

        <button className="cta" disabled={!ready || busy} onClick={submit}><Icon name="link" size={18} />{busy ? 'Creating…' : 'Create invoice link'}</button>
        {err && <p className="inline-error">{err}</p>}
      </div>

      <div className="m-side">
        <div className="m-card m-preview">
          <div className="row between"><span className="eyebrow">Invoice link</span><span className={`badge ${created ? 'ok' : ''}`}>{created ? 'Active' : 'Draft'}</span></div>
          <div className="m-preview-body">
            <span className="icon-tile big"><Icon name="link" size={26} /></span>
            <span className="eyebrow">{title.trim() || 'Invoice'}</span>
            <div className="m-preview-amount">${amount || '0.00'}<span>USD</span></div>
          </div>
          <div className="m-preview-row"><span className="muted">Settles as</span>{tok ? <strong><TokenIcon symbol={tok.symbol} chain={chain} small />{tok.symbol} on {chainLabel(chain)}</strong> : <span className="muted">Not chosen yet</span>}</div>
          <div className="m-linkfield">
            <span className={url ? 'mono' : 'muted'}>{url ?? 'Your link appears here'}</span>
            <button type="button" className="icon-button" aria-label={copied ? 'Copied' : 'Copy link'} disabled={!url} onClick={copy}><Icon name={copied ? 'check' : 'copy'} size={18} /></button>
          </div>
          {created?.incentiveError && <p className="inline-error">The invoice was created, but the incentive was not: {created.incentiveError}</p>}
          {created && url && <ShareLink url={url} text={`Chip in for "${created.invoice.title}" ($${created.invoice.progress.totalUsd}) with any supported crypto:`} />}
          {created && <div className="row m-preview-actions"><a className="btn" href={`#/invoice/${created.invoice.slug}`}>Open invoice page</a></div>}
        </div>
      </div>
    </div>
  );
}

// ---------- list ----------

function InvoiceCard({ inv, token, chains, refresh }: { inv: InvoiceView; token: string; chains: CatalogChain[]; refresh: () => void }) {
  const [open, setOpen] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [hashes, setHashes] = useState<Record<string, string>>({});
  const [addInc, setAddInc] = useState(false);
  const [inc, setInc] = useState<IncDraft>(emptyIncentive);
  const [copied, setCopied] = useState(false);
  const run = async (fn: () => Promise<unknown>) => { setBusy(true); setMsg(null); try { await fn(); refresh(); } catch (e) { setMsg(errorMessage(e)); } finally { setBusy(false); } };
  const copy = async () => { try { await navigator.clipboard.writeText(linkFor(inv.slug)); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { setMsg('Could not copy. Open the invoice page and copy the link there.'); } };
  const pending = inv.merchant?.rewards.filter((r) => r.status === 'pending') ?? [];
  const nameOf = (id: string) => chains.flatMap((c) => c.tokens).find((t) => t.assetId === id)?.symbol;
  return (
    <div className="m-card inv-card">
      <div className="row between" style={{ alignItems: 'flex-start', gap: 'var(--s3)' }}>
        <div><strong><a className="inv-card-link" href={`#/invoice/${inv.slug}`}>{inv.title}</a></strong><div className="muted small">{inv.settlement.symbol} on {chainLabel(inv.settlement.blockchain)} · created {new Date(inv.createdAt).toLocaleDateString()}</div></div>
        <span className={`badge ${inv.status === 'completed' ? 'ok' : inv.status === 'open' ? '' : 'bad'}`}>{STATUS_LABEL[inv.status]}</span>
      </div>
      <FundingProgress p={inv.progress} />
      <div className="row" style={{ gap: 'var(--s2)', flexWrap: 'wrap' }}>
        <a className="btn" href={`#/invoice/${inv.slug}`}>Open</a>
        <button className="btn" onClick={copy}>{copied ? 'Copied' : 'Copy link'}</button>
        <button className="link small" onClick={() => setOpen(!open)}>{open ? 'Hide details' : `Details (${inv.contributions.length} contributions)`}</button>
      </div>
      {open && (
        <div className="stack" style={{ gap: 'var(--s3)' }}>
          {inv.settled && <p className="small ok-text">Settled: ${inv.settled.usd} delivered to your address across {inv.settled.contributions} confirmed {inv.settled.contributions === 1 ? 'contribution' : 'contributions'}.</p>}
          {Number(inv.progress.overpaidUsd) > 0 && <p className="warn small">${inv.progress.overpaidUsd} more than the invoice total was delivered (a late payment arrived after its share was reused). You may want to refund it.</p>}
          {inv.status === 'partially_funded' && <p className="warn small">The invoice expired with ${inv.progress.confirmedUsd} of ${inv.progress.totalUsd} funded. Those payments already reached your address.</p>}
          {inv.campaigns.length > 0 && <ul className="small">{inv.campaigns.map((c) => <li key={c.id}>{campaignText(c, nameOf)} · ${c.remainingBudgetUsd} of ${c.maxBudgetUsd} budget left{c.live ? '' : ' · ended'}</li>)}</ul>}
          {pending.length > 0 && (
            <div>
              <span className="eyebrow">Rewards you owe (${inv.rewards.pendingUsd})</span>
              {pending.map((r) => (
                <div key={r.id} className="row inv-reward">
                  <span className="mono small">{shortAddr(r.recipient, 6, 4)}</span><strong>${r.amountUsd}</strong>
                  <input aria-label="Transfer hash" placeholder="Transfer hash after you pay" value={hashes[r.id] ?? ''} onChange={(e) => setHashes({ ...hashes, [r.id]: e.target.value.trim() })} />
                  <button className="btn" disabled={busy || (hashes[r.id] ?? '').length < 8} onClick={() => run(() => api.markRewardPaid(token, inv.slug, r.id, hashes[r.id]))}>Mark paid</button>
                </div>
              ))}
            </div>
          )}
          {inv.status === 'open' && (
            <>
              <button className="link small" onClick={() => setAddInc(!addInc)}>{addInc ? 'Close' : 'Add an incentive'}</button>
              {addInc && (
                <>
                  <IncentiveForm chains={chains} d={inc} set={setInc} />
                  <button className="btn primary" disabled={busy || !incentiveReady(inc)} onClick={() => run(async () => { await api.addIncentive(token, inv.slug, incentiveInput(inc)); setAddInc(false); setInc(emptyIncentive()); })}>Add incentive</button>
                </>
              )}
              <button className="btn" disabled={busy} onClick={() => { if (window.confirm('Cancel this invoice? Contributions already paying will still complete and reach your address.')) void run(() => api.cancelInvoice(token, inv.slug)); }}>Cancel invoice</button>
            </>
          )}
          {msg && <p className="inline-error">{msg}</p>}
        </div>
      )}
    </div>
  );
}

function SignedIn({ token, address, creating, onSignOut, onCreated }: { token: string; address: string; creating: boolean; onSignOut: () => void; onCreated: () => void }) {
  const [chains, setChains] = useState<CatalogChain[]>([]);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [list, setList] = useState<InvoiceView[] | null>(null);
  const [listErr, setListErr] = useState<string | null>(null);
  useEffect(() => { api.catalog().then((c) => setChains(c.chains)).catch((e) => setLoadErr(errorMessage(e))); }, []);
  const load = useCallback(async () => {
    try { setList((await api.merchantInvoices(token)).invoices); setListErr(null); }
    catch (e: any) { if (e?.status === 401) onSignOut(); else setListErr(errorMessage(e)); }
  }, [token, onSignOut]);
  const returns = useReturns();
  const active = useTabActive();
  // Refresh at once on coming back to this tab, then every 10 seconds while it is on screen.
  useEffect(() => {
    void load();
    if (!active) return;
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, [load, returns, active]);
  return (
    <div className="stack" style={{ gap: 'var(--s6)' }}>
      <div className="row between"><p className="text-3 small">Signed in as <span className="mono">{shortAddr(address, 8, 6)}</span></p><button className="link" onClick={onSignOut}>Sign out</button></div>
      {creating ? (loadErr ? <p className="inline-error">{loadErr}</p> : <CreateInvoice token={token} chains={chains} onCreated={() => { void load(); onCreated(); }} />) : (
        <div className="stack" style={{ gap: 'var(--s4)' }}>
          <div className="m-list-head"><h2>Your group invoices</h2><p className="muted small">Invoices you created or contributed to</p></div>
          {list === null ? (listErr ? <p className="inline-error">{listErr}</p> : <Skeleton w="100%" h="96px" block />)
            : list.length === 0 ? <p className="text-3">No invoices yet. Create your first one with the button above.</p>
            : list.map((inv) => <InvoiceCard key={inv.slug} inv={inv} token={token} chains={chains} refresh={() => void load()} />)}
          {list && listErr && <p className="inline-error">{listErr}</p>}
        </div>
      )}
    </div>
  );
}

function SmartHero({ canCreate, onCreate }: { canCreate: boolean; onCreate: () => void }) {
  const [input, setInput] = useState('');
  const slug = invoiceSlugFromInput(input);
  const open = () => { if (slug) window.location.hash = `#/invoice/${slug}`; };
  return (
    <section className="m-hero" aria-label="Smart Checkout">
      <span className="m-hero-eyebrow">Smart Checkout</span>
      <h2>Make payments together, using the crypto you already have.</h2>
      <div className="m-hero-grid">
        <button type="button" className="m-hero-card primary" onClick={onCreate} disabled={!canCreate}>
          <span className="icon-tile"><Icon name="plus" size={22} /></span>
          <span className="m-hero-card-title">Create an invoice <Icon name="arrow" size={18} /></span>
          <span className="muted small">{canCreate ? 'Create a payment request and invite others to contribute.' : 'Sign in below to create a payment request.'}</span>
        </button>
        <div className="m-hero-card">
          <span className="icon-tile"><Icon name="send" size={22} /></span>
          <span className="m-hero-card-title">Join a payment</span>
          <span className="muted small">Contribute to an existing shared invoice.</span>
          <div className="m-join">
            <label className="m-join-field"><Icon name="link" size={16} /><input aria-label="Invoice link" placeholder="Payment link or invoice id" value={input} spellCheck={false} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') open(); }} /></label>
            <button type="button" className="btn" disabled={!slug} onClick={open}>Open</button>
          </div>
        </div>
      </div>
    </section>
  );
}

function HowItWorks() {
  const steps = [
    { icon: 'pen' as const, title: 'Create an invoice', body: 'Set the amount and the stablecoin you want to receive.' },
    { icon: 'send' as const, title: 'Share the link', body: 'Send it on WhatsApp, Telegram, X or email. No account needed to open it.' },
    { icon: 'coins' as const, title: 'Everyone chips in', body: 'Each person pays their share with the crypto they hold. You get one settlement.' },
  ];
  return (
    <section className="m-card m-how">
      <h2>How Smart Checkout works</h2>
      <ol>{steps.map((st, n) => <li key={st.title}><span className="icon-tile"><Icon name={st.icon} size={18} /></span><div><strong>{n + 1}. {st.title}</strong><p className="muted small">{st.body}</p></div></li>)}</ol>
    </section>
  );
}

export function Invoices() {
  const w = useWallets();
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const go = async (family: 'evm' | 'svm') => { setErr(null); setBusy(true); try { await w.signIn(family); } catch (e) { setErr(errorMessage(e)); } finally { setBusy(false); } };
  return (
    <>
      <section className="page-head"><h1>Merchant</h1></section>
      <MerchantTabs current="invoices" action={w.session ? { label: creating ? 'Back to invoices' : 'New invoice', icon: creating ? 'back' : 'plus', primary: !creating, onClick: () => setCreating(!creating) } : undefined} />
      {!creating && <SmartHero canCreate={!!w.session} onCreate={() => setCreating(true)} />}
      {w.session ? <SignedIn token={w.session.token} address={w.session.address} creating={creating} onSignOut={w.signOut} onCreated={() => undefined} /> : (
        <section className="column">
          <div className="m-card m-signin">
            <div className="m-card-head"><span className="icon-tile"><Icon name="wallet" size={22} /></span><div><span className="eyebrow">Merchant</span><h2>Sign in to create invoices</h2></div></div>
            <div className="row">
              <button className="btn primary" disabled={!w.evm || busy} onClick={() => go('evm')}>{w.evm ? `Sign in with ${w.evm.name}` : 'Connect an EVM wallet first'}</button>
              <button className="btn primary" disabled={!w.svm || busy} onClick={() => go('svm')}>{w.svm ? `Sign in with ${w.svm.name}` : 'Connect a Solana wallet first'}</button>
            </div>
            {err && <p className="inline-error">{err}</p>}
          </div>
        </section>
      )}
      {!creating && <HowItWorks />}
    </>
  );
}
