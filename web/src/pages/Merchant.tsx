import { useCallback, useEffect, useState } from 'react';
import { MerchantTabs } from '../components/MerchantTabs.tsx';
import { api } from '../lib/api.ts';
import type { AttemptView, CatalogChain, CatalogToken, RequestView } from '../lib/types.ts';
import { chainLabel, formatTokenPrice, shortAddr, tokenOptionLabel } from '../lib/labels.ts';
import { errorMessage } from '../lib/errors.ts';
import { validateAddress } from '../../../shared/src/addresses.ts';
import { useWallets } from '../wallets/WalletContext.tsx';
import { ChainIcon, Icon, Skeleton, TokenIcon } from '../components/Icon.tsx';
import { IconSelect } from '../components/IconSelect.tsx';
import { Countdown } from '../components/Countdown.tsx';
import { ShareLink } from '../components/ShareLink.tsx';
import { AlertsPrompt } from '../components/AlertsPrompt.tsx';
import { shareText } from '../lib/share.ts';
import { useReturns, useTabActive } from '../components/TabPane.tsx';

const linkFor = (slug: string) => `${window.location.origin}/#/pay/${slug}`;

type MerchantData = Awaited<ReturnType<typeof api.merchantRequests>>;

/** The merchant's requests and stats, refreshed every 10 seconds and whenever `refreshKey` changes. */
function useMerchantData(token: string, refreshKey: number, onExpired: () => void) {
  const [data, setData] = useState<MerchantData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setData(await api.merchantRequests(token)); setErr(null); }
    catch (e: any) { if (e?.status === 401) onExpired(); else setErr(errorMessage(e)); }
  }, [token, onExpired]);
  const active = useTabActive();
  useEffect(() => {
    load();
    if (!active) return; // a tab kept in the background does not poll
    const t = setInterval(load, 10000);
    return () => clearInterval(t);
  }, [load, refreshKey, active]);
  return { data, err };
}

function SignIn() {
  const w = useWallets();
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async (family: 'evm' | 'svm') => {
    setErr(null); setBusy(true);
    try { await w.signIn(family); } catch (e) { setErr(errorMessage(e)); } finally { setBusy(false); }
  };
  return (
    <div className="m-card m-signin">
      <div className="m-card-head">
        <span className="icon-tile"><Icon name="wallet" size={22} /></span>
        <div><span className="eyebrow">Merchant</span><h2>Sign in to create links</h2></div>
      </div>
      <div className="row">
        <button className="btn primary" disabled={!w.evm || busy} onClick={() => go('evm')}>{w.evm ? `Sign in with ${w.evm.name}` : 'Connect an EVM wallet first'}</button>
        <button className="btn primary" disabled={!w.svm || busy} onClick={() => go('svm')}>{w.svm ? `Sign in with ${w.svm.name}` : 'Connect a Solana wallet first'}</button>
      </div>
      {err && <p className="inline-error">{err}</p>}
    </div>
  );
}

const HISTORY_LIMIT = 5;

function CreateRequest({ token, chains, stats, onCreated }: { token: string; chains: CatalogChain[]; stats: MerchantData['stats'] | null; onCreated: () => void }) {
  const w = useWallets();
  const [chain, setChain] = useState('');
  const [tok, setTok] = useState<CatalogToken | null>(null);
  const [amount, setAmount] = useState('');
  const [recipient, setRecipient] = useState('');
  const [description, setDescription] = useState('');
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [created, setCreated] = useState<RequestView | null>(null);
  const [copied, setCopied] = useState(false);

  const current = chains.find((c) => c.blockchain === chain);
  const check = chain && recipient ? validateAddress(chain, recipient) : null;
  const connectedHere = chain ? (validateAddress(chain, w.evm?.address ?? '').status === 'valid' ? w.evm?.address : validateAddress(chain, w.svm?.address ?? '').status === 'valid' ? w.svm?.address : undefined) : undefined;
  const ready = !!tok && /^\d+(\.\d+)?$/.test(amount) && Number(amount) > 0 && !!check && check.status !== 'invalid' && (check.status === 'valid' || ack);

  // Editing the form after a link was made returns the preview to a draft, so a stale link is never shown for new values.
  const edit = <T,>(set: (v: T) => void) => (v: T) => { set(v); setCreated(null); setCopied(false); };

  async function submit() {
    if (!tok) return;
    setBusy(true); setErr(null);
    try {
      const r = await api.createRequest(token, { destAssetId: tok.assetId, amount, recipient, description: description.trim() || undefined, acknowledgeUncheckedAddress: ack });
      setCreated(r); setCopied(false); onCreated();
    } catch (e) { setErr(errorMessage(e)); } finally { setBusy(false); }
  }

  const url = created ? linkFor(created.slug) : null;
  const copy = async () => { if (!url) return; try { await navigator.clipboard.writeText(url); setCopied(true); } catch { setCopied(false); } };

  return (
    <div className="m-grid">
      <div className="m-card">
        <div className="m-card-head">
          <span className="icon-tile"><Icon name="link" size={22} /></span>
          <div><span className="eyebrow">New request</span><h2>Create payment link</h2></div>
        </div>

        <span className="eyebrow m-label">Amount</span>
        <div className="m-box m-amount">
          <div className="m-amount-row">
            <input inputMode="decimal" aria-label={`Amount${tok ? ` in ${tok.symbol}` : ''}`} placeholder="0.00" value={amount} onChange={(e) => edit(setAmount)(e.target.value.trim())} />
            <IconSelect className="token-select" alignRight ariaLabel="Token" value={tok?.assetId ?? ''} disabled={!current}
              placeholder={current ? 'Select token' : 'Pick a network'} placeholderIcon={<span className="token-icon empty">?</span>}
              options={(current?.tokens ?? []).map((t) => ({
                value: t.assetId, label: tokenOptionLabel(t), detail: formatTokenPrice(t.price) || undefined,
                icon: <TokenIcon symbol={t.symbol} chain={chain} small plain={t.duplicateSymbol} />,
                selectedIcon: <TokenIcon symbol={t.symbol} chain={chain} plain={t.duplicateSymbol} />,
              }))}
              onChange={(id) => { edit(setTok)(current?.tokens.find((t) => t.assetId === id) ?? null); setAck(false); }} />
          </div>
          <div className="asset-bottom">
            <IconSelect className="chain-select-wrap" arrowSize={14} ariaLabel="Settle to network" value={chain}
              placeholder="Select network" placeholderIcon={<span className="chain-icon small empty">?</span>}
              options={chains.map((c) => ({ value: c.blockchain, label: chainLabel(c.blockchain), icon: <ChainIcon chain={c.blockchain} small /> }))}
              onChange={(v) => { setChain(v); edit(setTok)(null); setAck(false); }} />
          </div>
        </div>
        {tok && amount && /^\d+\.\d+$/.test(amount) && amount.split('.')[1].length > tok.decimals && <small className="warn m-note">{tok.symbol} supports at most {tok.decimals} decimal places.</small>}
        {tok?.duplicateSymbol && <small className="warn m-note">Another token on this network shares the symbol {tok.symbol}. Check the contract before continuing.</small>}

        <span className="eyebrow m-label">Recipient address{chain ? ` on ${chainLabel(chain)}` : ''}</span>
        <div className="m-box m-input">
          <input aria-label="Recipient address" placeholder="Where the funds should arrive" value={recipient} onChange={(e) => { edit(setRecipient)(e.target.value.trim()); setAck(false); }} spellCheck={false} />
        </div>
        {connectedHere && !recipient && <button type="button" className="link m-note" onClick={() => edit(setRecipient)(connectedHere)}>Use my connected address ({shortAddr(connectedHere)})</button>}
        {check?.status === 'invalid' && <small className="warn m-note">{check.reason}</small>}
        {check?.status === 'unchecked' && (
          <small className="warn m-note">SpendX cannot validate {chainLabel(chain)} addresses yet. A wrong address means lost funds.
            <label className="check"><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> I have double-checked this address</label>
          </small>
        )}

        <span className="eyebrow m-label">Note (optional)</span>
        <div className="m-box m-input">
          <input aria-label="Note" maxLength={140} placeholder="Invoice #1042" value={description} onChange={(e) => edit(setDescription)(e.target.value)} />
        </div>

        <div className="m-box m-payers">
          <span className="eyebrow">Payer can use</span>
          <div className="chips">
            <span className="chip"><ChainIcon chain="eth" small />EVM</span>
            <span className="chip"><ChainIcon chain="sol" small />Solana</span>
            <span className="chip"><ChainIcon chain="near" small />NEAR</span>
          </div>
        </div>

        <button className="cta" disabled={!ready || busy} onClick={submit}><Icon name="link" size={18} />{busy ? 'Creating…' : 'Create payment link'}</button>
        {err && <p className="inline-error">{err}</p>}
      </div>

      <div className="m-side">
        <div className="m-card m-preview">
          <div className="row between">
            <span className="eyebrow">Payment link</span>
            <span className={`badge ${created ? 'ok' : ''}`}>{created ? (created.status === 'paid' ? 'Paid' : 'Active') : 'Draft'}</span>
          </div>
          <div className="m-preview-body">
            <span className="icon-tile big"><Icon name="link" size={26} /></span>
            <span className="eyebrow">Request</span>
            <div className="m-preview-amount">{amount || '0.00'}<span>{tok?.symbol ?? ''}</span></div>
          </div>
          <div className="m-preview-row">
            <span className="muted">Settles on</span>
            {chain ? <strong><ChainIcon chain={chain} small />{chainLabel(chain)}</strong> : <span className="muted">Not chosen yet</span>}
          </div>
          {created?.expiresAt && created.status === 'open' && <div className="m-preview-row"><span className="muted">Expires in</span><strong><Countdown until={created.expiresAt} prefix="" /></strong></div>}
          <div className="m-linkfield">
            <span className={url ? 'mono' : 'muted'}>{url ?? 'Your link appears here'}</span>
            <button type="button" className="icon-button" aria-label={copied ? 'Copied' : 'Copy link'} disabled={!url} onClick={copy}><Icon name={copied ? 'check' : 'copy'} size={18} /></button>
          </div>
          {created && url && <ShareLink url={url} text={shareText(created.destination.amountFormatted, created.destination.symbol, created.description)} />}
          {created && (
            <div className="row m-preview-actions">
              <a className="btn" href={`#/pay/${created.slug}`}>Open payment page</a>
              <button className="btn" onClick={() => { setAmount(''); setDescription(''); setCreated(null); setCopied(false); }}>Create another</button>
            </div>
          )}
        </div>

        <div className="m-card m-statbar">
          {stats ? (
            <>
              <div><strong>{stats.total}</strong><span>Total links</span></div>
              <div><strong>{stats.paid}</strong><span>Successful</span></div>
              <div><strong>{stats.pending}</strong><span>Pending</span></div>
            </>
          ) : [0, 1, 2].map((i) => <div key={i}><Skeleton w="36px" h="26px" /><Skeleton w="64px" h="12px" /></div>)}
        </div>
      </div>
    </div>
  );
}

function LinksList({ data, err }: { data: MerchantData | null; err: string | null }) {
  const [copiedSlug, setCopiedSlug] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);

  const chip = (a: AttemptView | null, status: string) =>
    status === 'cancelled' ? <span className="badge bad">Cancelled</span>
    : status === 'expired' ? <span className="badge bad">Expired</span>
    : a ? <span className={`badge ${a.state === 'destination_confirmed' ? 'ok' : a.terminal ? 'bad' : ''}`}>{a.stateLabel}</span>
    : <span className="badge">{status === 'paid' ? 'Paid' : 'Open'}</span>;

  const copy = async (slug: string) => {
    try { await navigator.clipboard.writeText(linkFor(slug)); setCopiedSlug(slug); setTimeout(() => setCopiedSlug((c) => (c === slug ? null : c)), 2000); }
    catch { setActionErr('Could not copy. Select the link and copy it manually.'); }
  };

  const rows = data ? [...data.requests].sort((x, y) => +new Date(y.request.createdAt) - +new Date(x.request.createdAt)).slice(0, HISTORY_LIMIT) : [];
  return (
    <div className="m-card m-history">
      <div className="m-list-head"><h2>Your payment links</h2><p className="muted small">One payer per link, paid in any token and settled in the stablecoin you choose</p></div>
      {!data ? (
        err ? <p className="inline-error">{err}</p> : <><Skeleton w="100%" h="48px" block /><div style={{ height: 'var(--s3)' }} /><Skeleton w="100%" h="48px" block /></>
      ) : rows.length === 0 ? <p className="text-3">No payment links yet. Create your first one with the button above.</p> : (
        <ul className="m-rows">
          {rows.map(({ request: r, latestAttempt: a }) => {
            const active = r.status === 'open';
            return (
              <li key={r.slug} className="m-row">
                <div className="m-row-main">
                  <strong>{r.description || 'Payment link'}</strong>
                  <span className="muted small">{r.destination.symbol} on {chainLabel(r.destination.blockchain)} · {new Date(r.createdAt).toLocaleDateString()}{active && r.expiresAt ? <> · <Countdown until={r.expiresAt} /></> : null}</span>
                </div>
                <span className="m-row-amount"><TokenIcon symbol={r.destination.symbol} chain={r.destination.blockchain} small />{r.destination.amountFormatted} {r.destination.symbol}</span>
                <span className="m-row-end">
                  {chip(a, r.status)}
                  {active ? (
                    <button type="button" className="icon-button" style={{ width: 28, height: 28 }} aria-label={copiedSlug === r.slug ? 'Copied' : 'Copy link'} title={copiedSlug === r.slug ? 'Copied' : 'Copy link'} onClick={() => copy(r.slug)}>
                      <Icon name={copiedSlug === r.slug ? 'check' : 'copy'} size={16} />
                    </button>
                  ) : a ? <a className="icon-button" style={{ width: 28, height: 28 }} href={`#/attempt/${a.id}`} aria-label="View payment"><Icon name="chevron" size={16} /></a> : null}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {data && data.requests.length > HISTORY_LIMIT && (
        <p className="m-history-more"><span className="muted small">Showing your {HISTORY_LIMIT} most recent links.</span> <a className="link-button" href="#/activity">View all in Activity <Icon name="chevron" size={16} /></a></p>
      )}
      {actionErr && <p className="inline-error">{actionErr}</p>}
      {data && err && <p className="inline-error">{err}</p>}
    </div>
  );
}

function SmartPromo() {
  return (
    <div className="m-card m-promo">
      <span className="icon-tile"><Icon name="coins" size={22} /></span>
      <h2>One bill, many payers</h2>
      <p className="muted">Smart Checkout lets several people pay one invoice together, each with the crypto they already hold, while you receive a single settlement.</p>
      <a className="cta" href="#/invoices">Open Smart Checkout <Icon name="arrow" size={16} /></a>
    </div>
  );
}

function SignedIn({ token, address, family, creating, onSignOut }: { token: string; address: string; family: string; creating: boolean; onSignOut: () => void }) {
  const [chains, setChains] = useState<CatalogChain[]>([]);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => { api.catalog().then((c) => setChains(c.chains)).catch((e) => setLoadErr(errorMessage(e))); }, []);
  const returns = useReturns();
  const { data, err } = useMerchantData(token, tick + returns, onSignOut); // refetches at once when you come back to this tab
  return (
    <div className="stack" style={{ gap: 'var(--s6)' }}>
      <div className="row between">
        <p className="text-3 small">Signed in as <span className="mono">{shortAddr(address, 8, 6)}</span> ({family === 'evm' ? 'EVM' : 'Solana'})</p>
        <button className="link" onClick={onSignOut}>Sign out</button>
      </div>
      {creating
        ? (loadErr ? <p className="inline-error">{loadErr}</p> : <CreateRequest token={token} chains={chains} stats={data?.stats ?? null} onCreated={() => setTick((n) => n + 1)} />)
        : <div className="m-grid m-overview"><LinksList data={data} err={err} /><SmartPromo /></div>}
      <AlertsPrompt token={token} address={address} onExpired={onSignOut} />
    </div>
  );
}


export function Merchant() {
  const w = useWallets();
  const [creating, setCreating] = useState(false);
  return (
    <>
      <section className="page-head"><h1>Merchant</h1></section>
      <MerchantTabs current="links" action={w.session ? { label: creating ? 'Back to links' : 'Create a payment link', icon: creating ? 'back' : 'plus', primary: !creating, onClick: () => setCreating(!creating) } : undefined} />
      {w.session
        ? <SignedIn token={w.session.token} address={w.session.address} family={w.session.family} creating={creating} onSignOut={w.signOut} />
        : <section className="column"><SignIn /></section>}
    </>
  );
}
