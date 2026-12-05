/**
 * "Data by CoinGecko API", linked, as CoinGecko's attribution guide asks. Put it wherever CoinGecko data
 * (prices, price history, market and on-chain figures, logos, exchange rates) is shown.
 */
export const COINGECKO_URL = 'https://www.coingecko.com/en/api?utm_source=spendx&utm_medium=referral';

export function CoinGeckoCredit({ className }: { className?: string }) {
  return (
    <a className={className ? `cg-credit ${className}` : 'cg-credit'} href={COINGECKO_URL} target="_blank" rel="noopener noreferrer">Data by CoinGecko API</a>
  );
}
