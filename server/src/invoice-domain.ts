import type { WalletFamily } from '../../shared/src/chains.ts';

export interface Invoice {
  id: string;
  slug: string;
  merchantAddress: string;
  merchantFamily: WalletFamily;
  title: string;
  description?: string;
  totalCents: number;
  destAssetId: string;
  destBlockchain: string;
  destSymbol: string;
  destDecimals: number;
  recipient: string;
  allowGroup: boolean;
  expiresAt: string | null;
  status: 'open' | 'completed' | 'cancelled';
  completedAt?: string;
  createdAt: string;
}

export interface Contribution {
  id: string;
  invoiceId: string;
  /** the ordinary payment request that carries this contribution through NEAR Intents */
  requestId: string;
  contributorAddress: string;
  contributorFamily: WalletFamily;
  amountCents: number;
  /** what the merchant receives, in base units of the settlement token */
  destAmount: bigint;
  priceUsd: number;
  priceSource: 'coingecko' | 'oneclick-catalog';
  priceAt: string;
  /** counts against the invoice while true (reserved, in flight or confirmed) */
  active: boolean;
  createdAt: string;
}

export interface CampaignRecord {
  id: string;
  invoiceId: string;
  kind: 'percent_discount' | 'fixed_cashback';
  rewardBps: number | null;
  rewardCents: number | null;
  eligibleAssetId: string | null;
  eligibleBlockchain: string | null;
  minContributionCents: number;
  maxBudgetCents: number;
  expiresAt: string | null;
  createdAt: string;
}

export interface RewardRecord {
  id: string;
  campaignId: string;
  contributionId: string;
  invoiceId: string;
  recipientAddress: string;
  amountCents: number;
  sourceAssetId: string;
  sourceBlockchain: string;
  status: 'pending' | 'paid' | 'void';
  paidTxHash?: string;
  createdAt: string;
  settledAt?: string;
}

export interface Settlement { invoiceId: string; settledCents: number; contributionCount: number; completedAt: string }

export interface InvoiceRepository {
  createInvoice(i: Omit<Invoice, 'id' | 'createdAt' | 'status' | 'completedAt'>): Promise<Invoice>;
  getInvoiceBySlug(slug: string): Promise<Invoice | null>;
  getInvoiceById(id: string): Promise<Invoice | null>;
  listInvoicesByMerchant(address: string, limit: number): Promise<Invoice[]>;
  setInvoiceStatus(id: string, status: Invoice['status'], completedAt?: string): Promise<void>;

  /** Throws SpendXError('invoice_full') when the active contributions plus this one would exceed the invoice total. Atomic. */
  addContribution(c: Omit<Contribution, 'id' | 'createdAt'>): Promise<Contribution>;
  listContributions(invoiceId: string): Promise<Contribution[]>;
  /** Turning a contribution back on can throw SpendXError('invoice_full'). */
  setContributionActive(id: string, active: boolean): Promise<void>;
  /** Payment-request ids that belong to invoices of this merchant, so the payment-link list can leave them out. */
  contributionRequestIds(merchantAddress: string): Promise<Set<string>>;

  createCampaign(c: Omit<CampaignRecord, 'id' | 'createdAt'>): Promise<CampaignRecord>;
  listCampaigns(invoiceId: string): Promise<CampaignRecord[]>;

  /** Idempotent per contribution: a second call returns the existing record with created=false. */
  createReward(r: Omit<RewardRecord, 'id' | 'createdAt' | 'status'>): Promise<{ reward: RewardRecord; created: boolean }>;
  listRewards(invoiceId: string): Promise<RewardRecord[]>;
  /** Rewards of a campaign that are not void: what its budget has already committed. */
  committedBudget(campaignId: string): Promise<number>;
  markRewardPaid(id: string, invoiceId: string, txHash: string, settledAt: string): Promise<RewardRecord | null>;

  /** Idempotent per invoice. */
  recordSettlement(s: Settlement): Promise<Settlement>;
  getSettlement(invoiceId: string): Promise<Settlement | null>;
}
