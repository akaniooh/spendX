// Wallet inventory: what a wallet actually holds, kept separate from what NEAR Intents 1Click supports.
// Pure functions only (no web3.js, no React), so every rule is testable without a chain.
//
// An asset is identified by NETWORK + CONTRACT/MINT (never by symbol: anyone can mint a token called "USDC").

import { fromBaseUnits } from './amounts.ts';
import { familyOf } from './chains.ts';
import { TOKEN_PROGRAM_ID } from './spl.ts';

/** `sol:native`, `sol:EPjFW...` (mints are case-sensitive base58), `base:0x833589...` (EVM addresses are lower-cased). */
export function assetKey(network: string, contract: string | null | undefined): string {
  if (!contract) return `${network}:native`;
  return `${network}:${familyOf(network) === 'evm' ? contract.toLowerCase() : contract}`;
}

/**
 * The contract of a catalog token. NEAR tokens often list no contractAddress and are identified by their `nep141:` asset id,
 * so without this every NEAR token would collapse into `near:native`.
 */
export function contractOf(blockchain: string, assetId: string, contractAddress: string | null | undefined): string | null {
  if (contractAddress) return contractAddress;
  if (familyOf(blockchain) === 'near' && assetId.startsWith('nep141:')) return assetId.slice('nep141:'.length);
  return null;
}

// ---- Solana token accounts ----------------------------------------------------------------------------------------

export interface ParsedTokenAccount {
  pubkey: string;
  mint: string;
  amount: bigint;
  decimals: number;
  frozen: boolean;
}

const BASE58_ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/**
 * Validates the `value` array of a jsonParsed getTokenAccountsByOwner answer. Anything that is not exactly the expected
 * shape is skipped (RPC answers and token data are untrusted), and the number skipped is reported so a partial read is never hidden.
 */
export function parseTokenAccounts(value: unknown): { accounts: ParsedTokenAccount[]; skipped: number } {
  if (!Array.isArray(value)) return { accounts: [], skipped: 0 };
  const accounts: ParsedTokenAccount[] = [];
  let skipped = 0;
  for (const entry of value) {
    const info = (entry as any)?.account?.data?.parsed?.info;
    const pubkey = (entry as any)?.pubkey;
    const ta = info?.tokenAmount;
    const owner = (entry as any)?.account?.owner;
    const ok = typeof pubkey === 'string' && typeof info?.mint === 'string' && BASE58_ADDR.test(info.mint)
      && ta && typeof ta.amount === 'string' && /^\d+$/.test(ta.amount)
      && Number.isInteger(ta.decimals) && ta.decimals >= 0 && ta.decimals <= 255
      && (owner === undefined || owner === TOKEN_PROGRAM_ID); // classic program only: Token-2022 is deliberately not read
    if (!ok) { skipped++; continue; }
    accounts.push({ pubkey, mint: info.mint, amount: BigInt(ta.amount), decimals: ta.decimals, frozen: info.state === 'frozen' });
  }
  return { accounts, skipped };
}

export interface DiscoveredSplToken {
  mint: string;
  /** everything held across all token accounts of this mint, in base units */
  amountRaw: bigint;
  /** the part of `amountRaw` sitting in frozen accounts (held, but not sendable) */
  frozenRaw: bigint;
  decimals: number;
  /** how many token accounts hold this mint */
  accounts: number;
}

/** One entry per mint: balances of duplicate accounts are added up, zero balances are dropped. */
export function aggregateSplAccounts(accounts: ParsedTokenAccount[]): DiscoveredSplToken[] {
  const byMint = new Map<string, DiscoveredSplToken>();
  for (const a of accounts) {
    const cur = byMint.get(a.mint);
    if (!cur) {
      byMint.set(a.mint, { mint: a.mint, amountRaw: a.amount, frozenRaw: a.frozen ? a.amount : 0n, decimals: a.decimals, accounts: 1 });
      continue;
    }
    if (cur.decimals !== a.decimals) continue; // one mint has one scale: a conflicting row is bad data, so it is not added
    cur.amountRaw += a.amount;
    if (a.frozen) cur.frozenRaw += a.amount;
    cur.accounts += 1;
  }
  return [...byMint.values()].filter((t) => t.amountRaw > 0n).sort((a, b) => a.mint.localeCompare(b.mint));
}

/** What a wallet adapter can report about its own holdings, independent of any token list. */
export interface WalletDiscovery {
  /** native coin balance in base units (lamports for Solana) */
  native: bigint;
  tokens: DiscoveredSplToken[];
  /** false whenever some kinds of holdings were not scanned: the page must say so, not call this a full inventory */
  complete: boolean;
  notes: string[];
}

// ---- Support status (1Click catalog) ------------------------------------------------------------------------------

export type SupportStatus = 'supported' | 'unsupported' | 'unknown';

interface CatalogLike { blockchain: string; tokens: { assetId: string; contractAddress: string | null; symbol: string; decimals: number }[] }

/** Everything in the live 1Click catalog, keyed by asset identity (network + contract) and mapping to the 1Click asset id. Native coins are keyed `network:native`. */
export function catalogKeys(chains: CatalogLike[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const c of chains) for (const t of c.tokens) out.set(assetKey(c.blockchain, contractOf(c.blockchain, t.assetId, t.contractAddress)), t.assetId);
  return out;
}

/** `unknown` only when the catalog could not be loaded: an asset is never called unsupported on the strength of missing data. */
export function supportOf(network: string, contract: string | null, keys: Map<string, string> | null): SupportStatus {
  if (!keys) return 'unknown';
  return keys.has(assetKey(network, contract)) ? 'supported' : 'unsupported';
}

// ---- Amounts ------------------------------------------------------------------------------------------------------

/** Exact decimal string of a base-unit amount. */
export const amountString = (raw: bigint, decimals: number): string => fromBaseUnits(raw, decimals);

/** USD value of a base-unit amount. The token-unit conversion is exact (bigint); only the final multiplication by the price is floating point. */
export function usdValue(raw: bigint, decimals: number, priceUsd: number | null | undefined): number | null {
  if (priceUsd == null || !Number.isFinite(priceUsd) || priceUsd < 0) return null;
  const unit = 10n ** BigInt(decimals);
  const whole = Number(raw / unit);
  const frac = Number(raw % unit) / Number(unit);
  return (whole + frac) * priceUsd;
}

// ---- The inventory ------------------------------------------------------------------------------------------------

export interface InventoryAsset {
  /** assetKey(network, contract): the primary identity */
  key: string;
  network: string;
  contract: string | null;
  /** 1Click asset id when this asset is in the live catalog (that, and only that, makes it payable) */
  catalogAssetId: string | null;
  /** where the asset came from. Discovery finds more; the catalog path is the existing Portfolio behaviour */
  source: 'catalog-scan' | 'wallet-discovery';
  symbol: string | null;
  name: string | null;
  decimals: number;
  /** exact decimal string */
  amount: string;
  amountRaw: bigint | null;
  frozenRaw: bigint;
  /** the wallet address this balance belongs to */
  address: string | null;
  support: SupportStatus;
  /** the 1Click catalog's own price for this asset, when the catalog scan found it */
  catalogPriceUsd: number | null;
}

export interface CatalogHoldingLike {
  assetId: string;
  blockchain: string;
  symbol: string;
  decimals: number;
  contractAddress: string | null;
  amount: string;
  address: string | null;
  price: number | null;
}

/**
 * Wallet inventory = what the existing catalog scan found + what independent discovery found beyond it.
 * A mint found by both appears once (the catalog scan's row wins, so existing behaviour is unchanged).
 */
export function buildInventory(args: {
  catalogHoldings: CatalogHoldingLike[];
  discovered: { address: string; tokens: DiscoveredSplToken[] }[];
  keys: Map<string, string> | null;
  network?: string;
}): InventoryAsset[] {
  const network = args.network ?? 'sol';
  const out = new Map<string, InventoryAsset>();
  for (const h of args.catalogHoldings) {
    const contract = contractOf(h.blockchain, h.assetId, h.contractAddress);
    const key = assetKey(h.blockchain, contract);
    out.set(`${key}|${h.address ?? ''}`, {
      key, network: h.blockchain, contract, catalogAssetId: h.assetId, source: 'catalog-scan',
      symbol: h.symbol, name: null, decimals: h.decimals, amount: h.amount, amountRaw: null, frozenRaw: 0n,
      address: h.address, support: 'supported', catalogPriceUsd: h.price,
    });
  }
  for (const d of args.discovered) {
    for (const t of d.tokens) {
      const key = assetKey(network, t.mint);
      if (out.has(`${key}|${d.address}`)) continue;
      out.set(`${key}|${d.address}`, {
        key, network, contract: t.mint, catalogAssetId: args.keys?.get(key) ?? null, source: 'wallet-discovery',
        symbol: null, name: null, decimals: t.decimals, amount: amountString(t.amountRaw, t.decimals), amountRaw: t.amountRaw,
        frozenRaw: t.frozenRaw, address: d.address, support: supportOf(network, t.mint, args.keys), catalogPriceUsd: null,
      });
    }
  }
  return [...out.values()];
}
