// Collaborative invoice helpers for the pages. No React here, so the rules are testable.
import { evaluateCampaign } from '../../../shared/src/invoice.ts';
import type { ContributionState } from '../../../shared/src/invoice.ts';
import type { InvoiceService } from '../../../server/src/invoices.ts';

type Base = ReturnType<InvoiceService['view']>;
/** What the API returns for an invoice. `merchant` is only present for the signed-in merchant of that invoice. */
export type InvoiceView = Base & { merchant?: { rewards: { id: string; contributionId: string; recipient: string; amountUsd: string; status: 'pending' | 'paid' | 'void'; paidTxHash: string | null; campaignId: string }[] } };
export type InvoiceContribution = InvoiceView['contributions'][number];
export type InvoiceCampaign = InvoiceView['campaigns'][number];

export const STATE_LABEL: Record<ContributionState, string> = {
  reserved: 'Waiting for payment', processing: 'Processing', confirmed: 'Confirmed', needs_review: 'Under review',
  failed: 'Failed', refunded: 'Refunded', cancelled: 'Cancelled', expired: 'Expired',
};
export const STATE_TONE: Record<ContributionState, 'ok' | 'bad' | ''> = {
  reserved: '', processing: '', confirmed: 'ok', needs_review: 'bad', failed: 'bad', refunded: 'bad', cancelled: 'bad', expired: 'bad',
};

export const STATUS_LABEL: Record<InvoiceView['status'], string> = {
  open: 'Open', completed: 'Paid in full', cancelled: 'Cancelled', expired: 'Expired', partially_funded: 'Expired, partly funded',
};

const toCents = (usd: string) => Math.round(Number(usd) * 100);

export interface RewardPreview { campaign: InvoiceCampaign; rewardUsd: string; rewardCents: number }

/**
 * The best reward this contribution would qualify for, for display BEFORE paying. Same rules as the server, which re-checks
 * everything against the verified payment once it is confirmed. It is an offer, never a promise from SpendX.
 */
export function bestRewardPreview(campaigns: InvoiceCampaign[], i: { sourceAssetId: string; sourceBlockchain: string; amountCents: number; nowMs: number }): RewardPreview | null {
  let best: RewardPreview | null = null;
  for (const c of campaigns) {
    if (!c.live) continue;
    const e = evaluateCampaign({
      id: c.id, kind: c.kind, rewardBps: c.rewardBps, rewardCents: c.rewardUsd === null ? null : toCents(c.rewardUsd),
      eligibleAssetId: c.eligibleAssetId, eligibleBlockchain: c.eligibleBlockchain, minContributionCents: toCents(c.minContributionUsd),
      maxBudgetCents: toCents(c.maxBudgetUsd), expiresAtMs: c.expiresAt ? Date.parse(c.expiresAt) : null,
    }, { sourceAssetId: i.sourceAssetId, sourceBlockchain: i.sourceBlockchain, amountCents: i.amountCents, atMs: i.nowMs, usedBudgetCents: toCents(c.maxBudgetUsd) - toCents(c.remainingBudgetUsd) });
    if (e.eligible && (!best || e.rewardCents > best.rewardCents)) best = { campaign: c, rewardCents: e.rewardCents, rewardUsd: (e.rewardCents / 100).toFixed(2) };
  }
  return best;
}

/** Plain description of an offer, for the merchant's and the contributor's view. */
export function campaignText(c: InvoiceCampaign, tokenName?: (assetId: string) => string | undefined): string {
  const who = c.eligibleAssetId ? `paying with ${tokenName?.(c.eligibleAssetId) ?? 'a specific token'}${c.eligibleBlockchain ? ` on ${c.eligibleBlockchain.toUpperCase()}` : ''}` : 'paying with any supported token';
  const min = Number(c.minContributionUsd) > 0 ? `, from $${c.minContributionUsd}` : '';
  return `${c.label} for ${who}${min}`;
}
