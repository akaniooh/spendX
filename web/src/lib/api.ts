import { clockOffsetFromDateHeader, setClockOffset } from './clock.ts';
import type { InvoiceView } from './invoice.ts';
import type { InvoiceService } from '../../../server/src/invoices.ts';
import type { MarketInfo } from '../../../server/src/market-intelligence.ts';
import type { RouteResult } from '../../../server/src/route-intelligence.ts';
import type { AssistantResult, AttemptView, CatalogChain, QuotePreview, RequestView, SwapPreview } from './types.ts';

export class ApiError extends Error {
  code: string;
  status: number;
  details?: unknown;
  constructor(code: string, message: string, status: number, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown, token?: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError('network', 'Cannot reach the SpendX server. Is it running?', 0);
  }
  const offset = clockOffsetFromDateHeader(res.headers.get('date'), Date.now());
  if (offset !== undefined) setClockOffset(offset);
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) {
    const e = data?.error;
    throw new ApiError(e?.code ?? 'error', e?.message ?? `Request failed (${res.status})`, res.status, e?.details);
  }
  return data as T;
}

export interface SwapBody {
  originAssetId: string;
  destAssetId: string;
  amount: string;
  payerAddress: string;
  recipient: string;
  slippageBps?: number;
  acknowledgeUncheckedAddress?: boolean;
}

export interface AlertStatus { enabled: boolean; email?: string; verified?: boolean }

export interface IncentiveInput { kind: 'percent_discount' | 'fixed_cashback'; percent?: string; rewardUsd?: string; eligibleAssetId?: string; minContributionUsd?: string; maxBudgetUsd: string; expiresInMinutes?: number }

/** The catalog barely changes: reuse it for a few minutes so pages that open again do not wait on it or flash empty. */
let catalogCache: { at: number; data: { chains: CatalogChain[] } } | null = null;
const CATALOG_TTL_MS = 5 * 60_000;
async function cachedCatalog() {
  if (catalogCache && Date.now() - catalogCache.at < CATALOG_TTL_MS) return catalogCache.data;
  const data = await call<{ chains: CatalogChain[] }>('GET', '/api/catalog');
  catalogCache = { at: Date.now(), data };
  return data;
}

export const api = {
  config: () => call<{ assistant: boolean; alerts?: boolean }>('GET', '/api/config'),
  /** Merchant email alerts: the address is confirmed with a code before anything is sent. */
  alertsStatus: (token: string) => call<AlertStatus>('GET', '/api/merchant/alerts', undefined, token),
  alertsEmail: (token: string, email: string) => call<AlertStatus>('POST', '/api/merchant/alerts/email', { email }, token),
  alertsVerify: (token: string, code: string) => call<AlertStatus>('POST', '/api/merchant/alerts/verify', { code }, token),
  alertsRemove: (token: string) => call<AlertStatus>('POST', '/api/merchant/alerts/remove', {}, token),
  assistant: (text: string) => call<AssistantResult>('POST', '/api/assistant', { text }),
  catalog: () => cachedCatalog(),
  /** Hourly prices for the last 7 days by token symbol (symbols only: no address or balance is sent). */
  priceHistory: (symbols: string[]) => call<{ series: Record<string, number[]>; error?: string | null }>('POST', '/api/price-history', { symbols }),
  /** Portfolio Intelligence: market data by network + contract (keys stay on the server). */
  intelMarket: (assets: { network: string; contract: string | null }[]) =>
    call<{ market: Record<string, MarketInfo>; source: string }>('POST', '/api/intelligence/market', { assets }),
  /** Portfolio Intelligence: a live DRY quote check. Moves no funds and creates nothing. */
  intelRoute: (b: { assetId: string; payerAddress: string; amountUsd?: number; solAddress?: string }) =>
    call<RouteResult>('POST', '/api/intelligence/routes', b),
  // ----- collaborative invoices -----
  createInvoice: (token: string, b: { title: string; description?: string; amountUsd: string; destAssetId: string; recipient: string; allowGroup: boolean; expiresInMinutes?: number; acknowledgeUncheckedAddress?: boolean; incentive?: IncentiveInput }) =>
    call<{ invoice: InvoiceView; incentiveError?: string }>('POST', '/api/merchant/invoices', b, token),
  merchantInvoices: (token: string) => call<{ invoices: InvoiceView[] }>('GET', '/api/merchant/invoices', undefined, token),
  merchantInvoice: (token: string, slug: string) => call<{ invoice: InvoiceView }>('GET', `/api/merchant/invoices/${encodeURIComponent(slug)}`, undefined, token),
  addIncentive: (token: string, slug: string, b: IncentiveInput) => call<{ invoice: InvoiceView }>('POST', `/api/merchant/invoices/${encodeURIComponent(slug)}/campaigns`, b, token),
  cancelInvoice: (token: string, slug: string) => call<{ invoice: InvoiceView }>('POST', `/api/merchant/invoices/${encodeURIComponent(slug)}/cancel`, {}, token),
  markRewardPaid: (token: string, slug: string, rewardId: string, txHash: string) =>
    call<{ invoice: InvoiceView }>('POST', `/api/merchant/invoices/${encodeURIComponent(slug)}/rewards/${encodeURIComponent(rewardId)}/paid`, { txHash }, token),
  invoice: (slug: string) => call<{ invoice: InvoiceView }>('GET', `/api/invoices/${encodeURIComponent(slug)}`),
  invoiceRoutes: (slug: string, b: { amountUsd: string; candidates: { assetId: string; payerAddress: string }[] }) =>
    call<Awaited<ReturnType<InvoiceService['solveRoutes']>>>('POST', `/api/invoices/${encodeURIComponent(slug)}/routes`, b),
  contribute: (slug: string, b: { amountUsd: string; contributorAddress: string; contributorFamily: 'evm' | 'svm' | 'near' }) =>
    call<{ contributionId: string; requestSlug: string; invoice: InvoiceView }>('POST', `/api/invoices/${encodeURIComponent(slug)}/contributions`, b),
  /** USD to local-currency rates for display (cached on the server). */
  rates: () => call<{ rates: Record<string, number> }>('GET', '/api/rates'),
  icons: () => call<{ chains: Record<string, string>; tokens: Record<string, string> }>('GET', '/api/icons'),
  challenge: (address: string, family: string) => call<{ challengeToken: string; message: string }>('POST', '/api/auth/challenge', { address, family }),
  verify: (b: { address: string; family: string; challengeToken: string; signature: string }) =>
    call<{ token: string; expiresAt: string; address: string; family: 'evm' | 'svm' }>('POST', '/api/auth/verify', b),
  createRequest: (token: string, b: { destAssetId: string; amount: string; recipient: string; description?: string; acknowledgeUncheckedAddress?: boolean }) =>
    call<RequestView>('POST', '/api/merchant/requests', b, token),
  merchantRequests: (token: string) =>
    call<{ stats: { total: number; paid: number; pending: number }; requests: { request: RequestView; latestAttempt: AttemptView | null }[] }>('GET', '/api/merchant/requests', undefined, token),
  activity: (token: string) =>
    call<{ items: { createdAt: string; attempt: AttemptView; request: RequestView | null }[] }>('GET', '/api/activity', undefined, token),
  request: (slug: string) => call<RequestView>('GET', `/api/requests/${encodeURIComponent(slug)}`),
  preview: (slug: string, b: { originAssetId: string; payerAddress: string }) => call<QuotePreview>('POST', `/api/requests/${encodeURIComponent(slug)}/preview`, b),
  createAttempt: (slug: string, b: { originAssetId: string; payerAddress: string }) => call<AttemptView>('POST', `/api/requests/${encodeURIComponent(slug)}/attempts`, b),
  swapPreview: (b: SwapBody) => call<SwapPreview>('POST', '/api/swaps/preview', b),
  createSwap: (b: SwapBody) => call<{ request: RequestView; attempt: AttemptView }>('POST', '/api/swaps', b),
  attempt: (id: string) => call<{ attempt: AttemptView; request: RequestView | null }>('GET', `/api/attempts/${encodeURIComponent(id)}`),
  signing: (id: string) => call<AttemptView>('POST', `/api/attempts/${encodeURIComponent(id)}/signing`),
  deposit: (id: string, b: { txHash: string; explorerUrl?: string }) => call<AttemptView>('POST', `/api/attempts/${encodeURIComponent(id)}/deposit`, b),
  cancel: (id: string) => call<AttemptView>('POST', `/api/attempts/${encodeURIComponent(id)}/cancel`),
};
