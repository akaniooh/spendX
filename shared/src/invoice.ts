// Collaborative invoices: the rules, as pure functions (no database, no network), so every one of them is testable.
//
// Design: an invoice is a USD target. Each contribution is its OWN exact-output NEAR Intents payment, sent straight to the
// merchant's address (SpendX never holds funds). A contribution counts only once its destination transfer is confirmed.

/** Longest wait after a quote deadline in which a late deposit can still be delivered (mirrors the payment engine). */
export const LATE_DEPOSIT_GRACE_MS = 30 * 60_000;
export const MIN_CONTRIBUTION_CENTS = 100;
export const MAX_INVOICE_CENTS = 100_000_000; // $1,000,000

// ---- Money (integer cents, never floats) --------------------------------------------------------------------------

/** "12.5" -> 1250. Throws a message fit to show a person. */
export function parseUsdToCents(input: string): number {
  const t = input.trim();
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(t)) throw new Error('Enter a dollar amount with at most two decimals, for example 25.50');
  const [w, f = ''] = t.split('.');
  const cents = Number(w) * 100 + Number(f.padEnd(2, '0'));
  if (cents <= 0) throw new Error('Amount must be greater than zero');
  if (cents > MAX_INVOICE_CENTS) throw new Error('Amount is above the $1,000,000 limit');
  return cents;
}

export const centsToUsd = (c: number): string => `${Math.trunc(c / 100)}.${String(Math.abs(c % 100)).padStart(2, '0')}`;

/**
 * How many base units of a token are worth `cents` at `priceUsd`, rounded UP to the next base unit so the merchant is never
 * shorted by rounding. Integer maths on a price scaled to 8 decimals.
 */
export function usdToBaseUnits(cents: number, decimals: number, priceUsd: number): bigint {
  if (!Number.isInteger(cents) || cents <= 0) throw new Error('Invalid amount');
  if (!Number.isFinite(priceUsd) || priceUsd <= 0) throw new Error('Invalid price');
  const price = BigInt(Math.round(priceUsd * 1e8));
  if (price <= 0n) throw new Error('Price is too small to use');
  const num = BigInt(cents) * 10n ** BigInt(decimals) * 100_000_000n;
  const den = 100n * price;
  const out = (num + den - 1n) / den;
  return out > 0n ? out : 1n;
}

// ---- Contribution state, derived from the payment engine (never typed in by a browser) ---------------------------------

export type ContributionState = 'reserved' | 'processing' | 'confirmed' | 'needs_review' | 'failed' | 'refunded' | 'cancelled' | 'expired';

/** States that still hold a share of the invoice (money is, or may be, on its way) and confirmed ones that are already in. */
export const HOLDING_STATES: ReadonlySet<ContributionState> = new Set(['reserved', 'processing', 'needs_review', 'confirmed']);

export interface AttemptLite { state: string; verification: string; quoteDeadlineMs: number; hasSourceTx: boolean }
export interface RequestLite { status: 'open' | 'paid' | 'cancelled'; createdAtMs: number }

const IN_FLIGHT = new Set(['payment_initiated', 'source_submitted', 'processing', 'incomplete_deposit']);

/** `attempts` newest first. */
export function deriveContributionState(req: RequestLite, attempts: AttemptLite[], nowMs: number, linkExpiryMs: number): ContributionState {
  // 'destination_confirmed' is the engine's "delivered" state; a verification mismatch is never counted as money received.
  if (attempts.some((a) => a.state === 'destination_confirmed' && a.verification !== 'mismatch')) return 'confirmed';
  if (attempts.some((a) => a.state === 'needs_review' || (a.state === 'destination_confirmed' && a.verification === 'mismatch'))) return 'needs_review';
  if (attempts.some((a) => IN_FLIGHT.has(a.state))) return 'processing';
  const live = attempts.find((a) => a.state === 'awaiting_payment');
  if (live && live.quoteDeadlineMs > nowMs) return 'reserved';
  // An expired attempt that did see a deposit can still be delivered or refunded for a while.
  const late = attempts.find((a) => a.state === 'expired' && a.hasSourceTx && nowMs < a.quoteDeadlineMs + LATE_DEPOSIT_GRACE_MS);
  if (late) return 'processing';
  if (attempts.length > 0) {
    const last = attempts[0];
    if (last.state === 'refunded') return 'refunded';
    if (last.state === 'failed') return 'failed';
    if (last.state === 'cancelled') return 'cancelled';
    return 'expired';
  }
  if (req.status === 'cancelled') return 'cancelled';
  if (req.status === 'open' && nowMs <= req.createdAtMs + linkExpiryMs) return 'reserved';
  return 'expired';
}

// ---- Funding progress -----------------------------------------------------------------------------------------------

export type InvoiceStatus = 'open' | 'completed' | 'cancelled' | 'expired' | 'partially_funded';

export interface InvoiceLite { totalCents: number; status: 'open' | 'completed' | 'cancelled'; expiresAtMs: number | null }

export interface Progress {
  totalCents: number;
  /** only contributions whose destination transfer is confirmed */
  confirmedCents: number;
  /** held by contributions still on their way (quote locked, payment in flight, or under review) */
  heldCents: number;
  outstandingCents: number;
  /** what a new contribution may still take: total - confirmed - held */
  availableCents: number;
  /** confirmed above the total (only possible when a late deposit lands after its share was released) */
  overpaidCents: number;
  percent: number;
  status: InvoiceStatus;
  canContribute: boolean;
}

export function invoiceProgress(inv: InvoiceLite, contribs: { amountCents: number; state: ContributionState }[], nowMs: number): Progress {
  const sum = (f: (s: ContributionState) => boolean) => contribs.filter((c) => f(c.state)).reduce((a, c) => a + c.amountCents, 0);
  const confirmed = sum((s) => s === 'confirmed');
  const held = sum((s) => s === 'reserved' || s === 'processing' || s === 'needs_review');
  const total = inv.totalCents;
  const expired = inv.expiresAtMs !== null && nowMs > inv.expiresAtMs;
  let status: InvoiceStatus;
  // "completed" is only ever the stored status, set after the confirmed total reached the target (see the service).
  if (inv.status === 'cancelled') status = 'cancelled';
  else if (inv.status === 'completed') status = 'completed';
  else if (expired) status = confirmed > 0 ? 'partially_funded' : 'expired';
  else status = 'open';
  const available = Math.max(0, total - confirmed - held);
  return {
    totalCents: total, confirmedCents: confirmed, heldCents: held,
    outstandingCents: Math.max(0, total - confirmed), availableCents: available, overpaidCents: Math.max(0, confirmed - total),
    percent: total > 0 ? Math.min(100, Math.floor((confirmed * 100) / total)) : 0,
    status, canContribute: status === 'open' && available > 0,
  };
}

/** Why a requested amount cannot be taken, or null. The server calls this; the page only mirrors it for a friendlier message. */
export function contributionProblem(i: { cents: number; availableCents: number; totalCents: number; allowGroup: boolean }): string | null {
  if (!Number.isInteger(i.cents) || i.cents <= 0) return 'Enter an amount greater than zero';
  if (!i.allowGroup && i.cents !== i.totalCents) return 'This invoice must be paid in full by one payer';
  if (i.cents > i.availableCents) return i.availableCents > 0 ? `Only $${centsToUsd(i.availableCents)} is still open on this invoice` : 'This invoice is fully funded or its remaining balance is already being paid';
  if (i.cents < MIN_CONTRIBUTION_CENTS && i.cents !== i.availableCents) return `The smallest contribution is $${centsToUsd(MIN_CONTRIBUTION_CENTS)}, unless you are paying the last of the balance`;
  return null;
}

// ---- Payment incentives ("bounties") ------------------------------------------------------------------------------------

export interface Campaign {
  id: string;
  kind: 'percent_discount' | 'fixed_cashback';
  /** percent_discount: basis points of the contribution (250 = 2.5%) */
  rewardBps: number | null;
  /** fixed_cashback: cents per eligible contribution */
  rewardCents: number | null;
  /** the contributor's SOURCE asset (1Click asset id, which already names the network). Null = any. */
  eligibleAssetId: string | null;
  eligibleBlockchain: string | null;
  minContributionCents: number;
  maxBudgetCents: number;
  expiresAtMs: number | null;
}

export const rewardFor = (c: Campaign, amountCents: number): number =>
  c.kind === 'percent_discount' ? Math.floor((amountCents * (c.rewardBps ?? 0)) / 10_000) : (c.rewardCents ?? 0);

export interface Eligibility { eligible: boolean; rewardCents: number; reason: string | null }

/**
 * Is this contribution eligible? `atMs` is when the contribution began (a campaign that was live then still applies when
 * a slow cross-chain transfer confirms later). `usedBudgetCents` is what earlier rewards of the campaign already took.
 */
export function evaluateCampaign(c: Campaign, i: { sourceAssetId: string | null; sourceBlockchain: string | null; amountCents: number; atMs: number; usedBudgetCents: number }): Eligibility {
  const no = (reason: string): Eligibility => ({ eligible: false, rewardCents: 0, reason });
  if (c.expiresAtMs !== null && i.atMs > c.expiresAtMs) return no('This offer has ended');
  if (c.eligibleBlockchain && i.sourceBlockchain !== c.eligibleBlockchain) return no('Only for payments from another network');
  if (c.eligibleAssetId && i.sourceAssetId !== c.eligibleAssetId) return no('Only for payments in a specific token');
  if (i.amountCents < c.minContributionCents) return no(`Needs a contribution of at least $${centsToUsd(c.minContributionCents)}`);
  const reward = rewardFor(c, i.amountCents);
  if (reward <= 0) return no('The reward would round to zero');
  if (i.usedBudgetCents + reward > c.maxBudgetCents) return no('The offer budget has run out');
  return { eligible: true, rewardCents: reward, reason: null };
}

/** The best eligible campaign (largest reward), or null. */
export function bestCampaign<T extends Campaign>(campaigns: T[], i: Parameters<typeof evaluateCampaign>[1] & { usedBudget: (id: string) => number }): { campaign: T; rewardCents: number } | null {
  let best: { campaign: T; rewardCents: number } | null = null;
  for (const c of campaigns) {
    const e = evaluateCampaign(c, { ...i, usedBudgetCents: i.usedBudget(c.id) });
    if (e.eligible && (!best || e.rewardCents > best.rewardCents)) best = { campaign: c, rewardCents: e.rewardCents };
  }
  return best;
}
