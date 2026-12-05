import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregateSplAccounts, assetKey, buildInventory, catalogKeys, parseTokenAccounts, supportOf, usdValue } from '../src/wallet-inventory.ts';
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '../src/spl.ts';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const ODD = '9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E';
const acct = (pubkey: string, mint: string, amount: string, decimals = 6, state = 'initialized', owner = TOKEN_PROGRAM_ID) =>
  ({ pubkey, account: { owner, data: { parsed: { info: { mint, state, tokenAmount: { amount, decimals } } } } } });

test('asset identity is network + contract, never the symbol; EVM is case-insensitive, Solana mints are not', () => {
  assert.equal(assetKey('sol', null), 'sol:native');
  assert.equal(assetKey('sol', USDC), `sol:${USDC}`);
  assert.notEqual(assetKey('sol', USDC), assetKey('sol', USDC.toLowerCase()));
  assert.equal(assetKey('base', '0xABCDEF0000000000000000000000000000000001'), assetKey('base', '0xabcdef0000000000000000000000000000000001'));
  assert.notEqual(assetKey('base', '0xabc'), assetKey('eth', '0xabc'));
});

test('duplicate token accounts of one mint are added up; zero balances dropped; frozen tracked', () => {
  const { accounts, skipped } = parseTokenAccounts([
    acct('A1', USDC, '1500000'), acct('A2', USDC, '2500000'), acct('A3', ODD, '0', 9), acct('A4', ODD, '7', 9, 'frozen'),
  ]);
  assert.equal(skipped, 0);
  const t = aggregateSplAccounts(accounts);
  const usdc = t.find((x) => x.mint === USDC)!;
  assert.equal(usdc.amountRaw, 4_000_000n);
  assert.equal(usdc.accounts, 2);
  const odd = t.find((x) => x.mint === ODD)!;
  assert.equal(odd.amountRaw, 7n);
  assert.equal(odd.frozenRaw, 7n);
  assert.equal(aggregateSplAccounts(parseTokenAccounts([acct('Z', ODD, '0', 9)]).accounts).length, 0);
});

test('malformed or Token-2022 rows are skipped and counted, never trusted', () => {
  const { accounts, skipped } = parseTokenAccounts([
    acct('A', USDC, '5'), acct('B', USDC, '-5'), acct('C', 'not-a-mint', '5'), acct('D', USDC, '5', 6, 'initialized', TOKEN_2022_PROGRAM_ID),
    { pubkey: 'E' }, null, acct('F', USDC, '5', 999),
  ]);
  assert.equal(accounts.length, 1);
  assert.equal(skipped, 6);
  assert.deepEqual(parseTokenAccounts('nope'), { accounts: [], skipped: 0 });
});

test('conflicting decimals for one mint are not added together', () => {
  const t = aggregateSplAccounts(parseTokenAccounts([acct('A', USDC, '100', 6), acct('B', USDC, '100', 9)]).accounts);
  assert.equal(t[0].amountRaw, 100n);
});

const chains = [
  { blockchain: 'sol', tokens: [
    { assetId: 'nep141:sol.omft.near', contractAddress: null, symbol: 'SOL', decimals: 9 },
    { assetId: 'nep141:sol-usdc', contractAddress: USDC, symbol: 'USDC', decimals: 6 },
  ] },
];

test('support status comes from network + mint in the live catalog, not from the symbol', () => {
  const keys = catalogKeys(chains);
  assert.equal(supportOf('sol', USDC, keys), 'supported');
  assert.equal(supportOf('sol', ODD, keys), 'unsupported');
  assert.equal(supportOf('eth', USDC, keys), 'unsupported');
  assert.equal(supportOf('sol', ODD, null), 'unknown', 'no catalog: unknown, never "unsupported"');
});

test('inventory: unsupported SPL tokens appear, a mint found by both paths appears once, catalog rows are untouched', () => {
  const keys = catalogKeys(chains);
  const inv = buildInventory({
    catalogHoldings: [{ assetId: 'nep141:sol-usdc', blockchain: 'sol', symbol: 'USDC', decimals: 6, contractAddress: USDC, amount: '4', address: 'W', price: 1 }],
    discovered: [{ address: 'W', tokens: aggregateSplAccounts(parseTokenAccounts([acct('A', USDC, '4000000'), acct('B', ODD, '12345', 9)]).accounts) }],
    keys,
  });
  assert.equal(inv.length, 2);
  const usdc = inv.find((a) => a.contract === USDC)!;
  assert.equal(usdc.source, 'catalog-scan');
  assert.equal(usdc.support, 'supported');
  const odd = inv.find((a) => a.contract === ODD)!;
  assert.equal(odd.source, 'wallet-discovery');
  assert.equal(odd.support, 'unsupported');
  assert.equal(odd.catalogAssetId, null, 'an unsupported asset has no payable asset id');
  assert.equal(odd.amount, '0.000012345');
  assert.equal(odd.symbol, null, 'no symbol is invented from nothing');
});

test('token-unit conversion is exact; USD value only multiplies by the price at the end', () => {
  assert.equal(usdValue(123456789n, 9, 2), 0.123456789 * 2);
  assert.equal(usdValue(10n ** 24n + 1n, 18, 1) !== null, true);
  assert.equal(usdValue(5n, 6, null), null);
  assert.equal(usdValue(5n, 6, NaN), null);
});

test('NEAR tokens without a listed contract are identified by their nep141 asset id, so they never collapse into one "native" asset', () => {
  const keys = catalogKeys([{ blockchain: 'near', tokens: [
    { assetId: 'nep141:wrap.near', contractAddress: null, symbol: 'wNEAR', decimals: 24 },
    { assetId: 'nep141:usdt.tether-token.near', contractAddress: null, symbol: 'USDT', decimals: 6 },
  ] }]);
  assert.equal(keys.size, 2);
  assert.equal(keys.get('near:wrap.near'), 'nep141:wrap.near');
  const inv = buildInventory({
    catalogHoldings: [{ assetId: 'nep141:wrap.near', blockchain: 'near', symbol: 'wNEAR', decimals: 24, contractAddress: null, amount: '1', address: 'a.near', price: 5 }],
    discovered: [], keys,
  });
  assert.equal(inv[0].key, 'near:wrap.near');
  assert.equal(inv[0].contract, 'wrap.near');
});
