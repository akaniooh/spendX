import { randomUUID } from 'node:crypto';
import { sameWalletAddress } from '../../shared/src/addresses.ts';
import { SpendXError } from './domain.ts';
import type { CampaignRecord, Contribution, Invoice, InvoiceRepository, RewardRecord, Settlement } from './invoice-domain.ts';

/** In-memory twin of the Supabase repository: same rules (including the capacity guard), for tests and local development. */
export class MemoryInvoiceRepository implements InvoiceRepository {
  invoices = new Map<string, Invoice>();
  contributions = new Map<string, Contribution>();
  campaigns = new Map<string, CampaignRecord>();
  rewards = new Map<string, RewardRecord>();
  settlements = new Map<string, Settlement>();
  private now: () => number;
  constructor(now: () => number = Date.now) { this.now = now; }
  private iso() { return new Date(this.now()).toISOString(); }

  async createInvoice(i: Omit<Invoice, 'id' | 'createdAt' | 'status' | 'completedAt'>) {
    if (this.invoices.size && [...this.invoices.values()].some((x) => x.slug === i.slug)) throw new Error('duplicate slug');
    const row: Invoice = { ...i, id: randomUUID(), status: 'open', createdAt: this.iso() };
    this.invoices.set(row.id, row);
    return row;
  }
  async getInvoiceBySlug(slug: string) { return [...this.invoices.values()].find((x) => x.slug === slug) ?? null; }
  async getInvoiceById(id: string) { return this.invoices.get(id) ?? null; }
  async listInvoicesByMerchant(address: string, limit: number) {
    return [...this.invoices.values()].filter((x) => sameWalletAddress(x.merchantAddress, address)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
  }
  async setInvoiceStatus(id: string, status: Invoice['status'], completedAt?: string) {
    const x = this.invoices.get(id);
    if (!x) return;
    x.status = status;
    if (completedAt) x.completedAt = completedAt;
  }

  private used(invoiceId: string, exceptId?: string) {
    return [...this.contributions.values()].filter((c) => c.invoiceId === invoiceId && c.active && c.id !== exceptId).reduce((s, c) => s + c.amountCents, 0);
  }
  async addContribution(c: Omit<Contribution, 'id' | 'createdAt'>) {
    const inv = this.invoices.get(c.invoiceId);
    if (!inv) throw new SpendXError('not_found', 'Invoice not found', 404);
    if ([...this.contributions.values()].some((x) => x.requestId === c.requestId)) throw new SpendXError('duplicate_contribution', 'That payment is already part of an invoice', 409);
    if (c.active && this.used(c.invoiceId) + c.amountCents > inv.totalCents) throw new SpendXError('invoice_full', 'This invoice no longer has room for that amount', 409);
    const row: Contribution = { ...c, id: randomUUID(), createdAt: this.iso() };
    this.contributions.set(row.id, row);
    return row;
  }
  async listContributions(invoiceId: string) {
    return [...this.contributions.values()].filter((c) => c.invoiceId === invoiceId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  async setContributionActive(id: string, active: boolean) {
    const c = this.contributions.get(id);
    if (!c || c.active === active) return;
    const inv = this.invoices.get(c.invoiceId)!;
    if (active && this.used(c.invoiceId, id) + c.amountCents > inv.totalCents) throw new SpendXError('invoice_full', 'This invoice no longer has room for that amount', 409);
    c.active = active;
  }
  async contributionRequestIds(merchantAddress: string) {
    const out = new Set<string>();
    for (const c of this.contributions.values()) {
      const inv = this.invoices.get(c.invoiceId);
      if (inv && sameWalletAddress(inv.merchantAddress, merchantAddress)) out.add(c.requestId);
    }
    return out;
  }

  async createCampaign(c: Omit<CampaignRecord, 'id' | 'createdAt'>) {
    const row: CampaignRecord = { ...c, id: randomUUID(), createdAt: this.iso() };
    this.campaigns.set(row.id, row);
    return row;
  }
  async listCampaigns(invoiceId: string) { return [...this.campaigns.values()].filter((c) => c.invoiceId === invoiceId).sort((a, b) => a.createdAt.localeCompare(b.createdAt)); }

  async createReward(r: Omit<RewardRecord, 'id' | 'createdAt' | 'status'>) {
    const existing = [...this.rewards.values()].find((x) => x.contributionId === r.contributionId);
    if (existing) return { reward: existing, created: false };
    const row: RewardRecord = { ...r, id: randomUUID(), status: 'pending', createdAt: this.iso() };
    this.rewards.set(row.id, row);
    return { reward: row, created: true };
  }
  async listRewards(invoiceId: string) { return [...this.rewards.values()].filter((r) => r.invoiceId === invoiceId); }
  async committedBudget(campaignId: string) {
    return [...this.rewards.values()].filter((r) => r.campaignId === campaignId && r.status !== 'void').reduce((s, r) => s + r.amountCents, 0);
  }
  async markRewardPaid(id: string, invoiceId: string, txHash: string, settledAt: string) {
    const r = this.rewards.get(id);
    if (!r || r.invoiceId !== invoiceId || r.status !== 'pending') return null;
    r.status = 'paid'; r.paidTxHash = txHash; r.settledAt = settledAt;
    return r;
  }

  async recordSettlement(s: Settlement) {
    const have = this.settlements.get(s.invoiceId);
    if (have) return have;
    this.settlements.set(s.invoiceId, s);
    return s;
  }
  async getSettlement(invoiceId: string) { return this.settlements.get(invoiceId) ?? null; }
}
