import { SpendXError } from './domain.ts';
import type { SupabaseLike } from './repo-supabase.ts';
import type { CampaignRecord, Contribution, Invoice, InvoiceRepository, RewardRecord, Settlement } from './invoice-domain.ts';

type Row = Record<string, any>;
const check = (res: { error: { code?: string; message: string } | null }, what: string) => {
  if (res.error) throw new Error(`Database error while ${what}: ${res.error.message}`);
};
const isCapacityError = (e: { code?: string; message: string } | null) => !!e && /invoice_over_capacity/.test(e.message);

const toInvoice = (x: Row): Invoice => ({
  id: x.id, slug: x.slug, merchantAddress: x.merchant_address, merchantFamily: x.merchant_family, title: x.title,
  description: x.description ?? undefined, totalCents: Number(x.total_usd_cents), destAssetId: x.dest_asset_id,
  destBlockchain: x.dest_blockchain, destSymbol: x.dest_symbol, destDecimals: x.dest_decimals, recipient: x.recipient,
  allowGroup: x.allow_group, expiresAt: x.expires_at ?? null, status: x.status, completedAt: x.completed_at ?? undefined, createdAt: x.created_at,
});
const toContribution = (x: Row): Contribution => ({
  id: x.id, invoiceId: x.invoice_id, requestId: x.request_id, contributorAddress: x.contributor_address, contributorFamily: x.contributor_family,
  amountCents: Number(x.amount_usd_cents), destAmount: BigInt(x.dest_amount_base_units), priceUsd: Number(x.price_usd),
  priceSource: x.price_source, priceAt: x.price_at, active: x.active, createdAt: x.created_at,
});
const toCampaign = (x: Row): CampaignRecord => ({
  id: x.id, invoiceId: x.invoice_id, kind: x.kind, rewardBps: x.reward_bps ?? null, rewardCents: x.reward_usd_cents === null || x.reward_usd_cents === undefined ? null : Number(x.reward_usd_cents),
  eligibleAssetId: x.eligible_asset_id ?? null, eligibleBlockchain: x.eligible_blockchain ?? null,
  minContributionCents: Number(x.min_contribution_usd_cents), maxBudgetCents: Number(x.max_budget_usd_cents), expiresAt: x.expires_at ?? null, createdAt: x.created_at,
});
const toReward = (x: Row): RewardRecord => ({
  id: x.id, campaignId: x.campaign_id, contributionId: x.contribution_id, invoiceId: x.invoice_id, recipientAddress: x.recipient_address,
  amountCents: Number(x.amount_usd_cents), sourceAssetId: x.source_asset_id, sourceBlockchain: x.source_blockchain, status: x.status,
  paidTxHash: x.paid_tx_hash ?? undefined, createdAt: x.created_at, settledAt: x.settled_at ?? undefined,
});

export class SupabaseInvoiceRepository implements InvoiceRepository {
  private db: SupabaseLike;
  constructor(db: SupabaseLike) { this.db = db; }

  async createInvoice(i: Omit<Invoice, 'id' | 'createdAt' | 'status' | 'completedAt'>) {
    const res = await this.db.from('invoices').insert({
      slug: i.slug, merchant_address: i.merchantAddress, merchant_family: i.merchantFamily, title: i.title, description: i.description ?? null,
      total_usd_cents: i.totalCents, dest_asset_id: i.destAssetId, dest_blockchain: i.destBlockchain, dest_symbol: i.destSymbol,
      dest_decimals: i.destDecimals, recipient: i.recipient, allow_group: i.allowGroup, expires_at: i.expiresAt,
    }).select().single();
    check(res, 'creating the invoice');
    return toInvoice(res.data);
  }
  async getInvoiceBySlug(slug: string) {
    const res = await this.db.from('invoices').select('*').eq('slug', slug).maybeSingle();
    check(res, 'reading the invoice');
    return res.data ? toInvoice(res.data) : null;
  }
  async getInvoiceById(id: string) {
    const res = await this.db.from('invoices').select('*').eq('id', id).maybeSingle();
    check(res, 'reading the invoice');
    return res.data ? toInvoice(res.data) : null;
  }
  async listInvoicesByMerchant(address: string, limit: number) {
    const res = await this.db.from('invoices').select('*').eq('merchant_address', address).order('created_at', { ascending: false }).limit(limit);
    check(res, 'listing invoices');
    return (res.data as Row[]).map(toInvoice);
  }
  async setInvoiceStatus(id: string, status: Invoice['status'], completedAt?: string) {
    const res = await this.db.from('invoices').update({ status, ...(completedAt ? { completed_at: completedAt } : {}) }).eq('id', id);
    check(res, 'updating the invoice');
  }

  async addContribution(c: Omit<Contribution, 'id' | 'createdAt'>) {
    const res = await this.db.from('invoice_contributions').insert({
      invoice_id: c.invoiceId, request_id: c.requestId, contributor_address: c.contributorAddress, contributor_family: c.contributorFamily,
      amount_usd_cents: c.amountCents, dest_amount_base_units: c.destAmount.toString(), price_usd: c.priceUsd, price_source: c.priceSource,
      price_at: c.priceAt, active: c.active,
    }).select().single();
    if (isCapacityError(res.error)) throw new SpendXError('invoice_full', 'This invoice no longer has room for that amount', 409);
    if (res.error?.code === '23505') throw new SpendXError('duplicate_contribution', 'That payment is already part of an invoice', 409);
    check(res, 'saving the contribution');
    return toContribution(res.data);
  }
  async listContributions(invoiceId: string) {
    const res = await this.db.from('invoice_contributions').select('*').eq('invoice_id', invoiceId).order('created_at', { ascending: true });
    check(res, 'listing contributions');
    return (res.data as Row[]).map(toContribution);
  }
  async setContributionActive(id: string, active: boolean) {
    const res = await this.db.from('invoice_contributions').update({ active }).eq('id', id);
    if (isCapacityError(res.error)) throw new SpendXError('invoice_full', 'This invoice no longer has room for that amount', 409);
    check(res, 'updating the contribution');
  }
  async contributionRequestIds(merchantAddress: string) {
    const inv = await this.db.from('invoices').select('id').eq('merchant_address', merchantAddress);
    check(inv, 'listing invoices');
    const ids = (inv.data as Row[]).map((x) => x.id);
    if (ids.length === 0) return new Set<string>();
    const res = await this.db.from('invoice_contributions').select('request_id').in('invoice_id', ids);
    check(res, 'listing contributions');
    return new Set<string>((res.data as Row[]).map((x) => x.request_id));
  }

  async createCampaign(c: Omit<CampaignRecord, 'id' | 'createdAt'>) {
    const res = await this.db.from('incentive_campaigns').insert({
      invoice_id: c.invoiceId, kind: c.kind, reward_bps: c.rewardBps, reward_usd_cents: c.rewardCents, eligible_asset_id: c.eligibleAssetId,
      eligible_blockchain: c.eligibleBlockchain, min_contribution_usd_cents: c.minContributionCents, max_budget_usd_cents: c.maxBudgetCents, expires_at: c.expiresAt,
    }).select().single();
    check(res, 'saving the incentive');
    return toCampaign(res.data);
  }
  async listCampaigns(invoiceId: string) {
    const res = await this.db.from('incentive_campaigns').select('*').eq('invoice_id', invoiceId).order('created_at', { ascending: true });
    check(res, 'listing incentives');
    return (res.data as Row[]).map(toCampaign);
  }

  async createReward(r: Omit<RewardRecord, 'id' | 'createdAt' | 'status'>) {
    const res = await this.db.from('reward_records').insert({
      campaign_id: r.campaignId, contribution_id: r.contributionId, invoice_id: r.invoiceId, recipient_address: r.recipientAddress,
      amount_usd_cents: r.amountCents, source_asset_id: r.sourceAssetId, source_blockchain: r.sourceBlockchain,
    }).select().single();
    if (res.error?.code === '23505') {
      const ex = await this.db.from('reward_records').select('*').eq('contribution_id', r.contributionId).single();
      check(ex, 'reading the reward');
      return { reward: toReward(ex.data), created: false };
    }
    check(res, 'recording the reward');
    return { reward: toReward(res.data), created: true };
  }
  async listRewards(invoiceId: string) {
    const res = await this.db.from('reward_records').select('*').eq('invoice_id', invoiceId).order('created_at', { ascending: true });
    check(res, 'listing rewards');
    return (res.data as Row[]).map(toReward);
  }
  async committedBudget(campaignId: string) {
    const res = await this.db.from('reward_records').select('amount_usd_cents,status').eq('campaign_id', campaignId);
    check(res, 'reading the incentive budget');
    return (res.data as Row[]).filter((x) => x.status !== 'void').reduce((s, x) => s + Number(x.amount_usd_cents), 0);
  }
  async markRewardPaid(id: string, invoiceId: string, txHash: string, settledAt: string) {
    const res = await this.db.from('reward_records').update({ status: 'paid', paid_tx_hash: txHash, settled_at: settledAt }).eq('id', id).eq('invoice_id', invoiceId).eq('status', 'pending').select().maybeSingle();
    check(res, 'updating the reward');
    return res.data ? toReward(res.data) : null;
  }

  async recordSettlement(s: Settlement) {
    const res = await this.db.from('invoice_settlements').insert({ invoice_id: s.invoiceId, settled_usd_cents: s.settledCents, contribution_count: s.contributionCount, completed_at: s.completedAt }).select().single();
    if (res.error?.code === '23505') return (await this.getSettlement(s.invoiceId))!;
    check(res, 'recording the settlement');
    return { invoiceId: res.data.invoice_id, settledCents: Number(res.data.settled_usd_cents), contributionCount: res.data.contribution_count, completedAt: res.data.completed_at };
  }
  async getSettlement(invoiceId: string) {
    const res = await this.db.from('invoice_settlements').select('*').eq('invoice_id', invoiceId).maybeSingle();
    check(res, 'reading the settlement');
    return res.data ? { invoiceId: res.data.invoice_id, settledCents: Number(res.data.settled_usd_cents), contributionCount: res.data.contribution_count, completedAt: res.data.completed_at } : null;
  }
}
