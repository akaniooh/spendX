import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { api } from '../lib/api.ts';
import { chainLabel } from '../lib/labels.ts';
import { catalogStats, scrollToSection } from '../lib/landing.ts';
import { COINGECKO_URL, CoinGeckoCredit } from '../components/CoinGeckoCredit.tsx';
import type { CatalogChain } from '../lib/types.ts';
import { ChainIcon, Icon, Skeleton, TokenIcon } from '../components/Icon.tsx';
import type { IconName } from '../components/Icon.tsx';
import '../landing.css';

const idx = (i: number) => ({ '--i': i }) as CSSProperties;

/* ---------- small pieces ---------- */

/** The SpendX logo mark (two overlapping rounded squares), drawn in the dark ink colour for use on the accent background. */
function LogoMark({ scale = 0.85 }: { scale?: number }) {
  return <span className="brand-mark lp-mark" style={{ '--k': scale } as CSSProperties} aria-hidden="true"><i /><b /></span>;
}

function Badge({ children }: { children: string }) {
  return <span className="lp-badge"><i />{children}</span>;
}

function SectionHead({ badge, title, lead, long }: { badge: string; title: string; lead?: string; long?: boolean }) {
  return (
    <div className={long ? 'lp-head lp-head-long lp-reveal' : 'lp-head lp-reveal'}>
      <Badge>{badge}</Badge>
      <h2>{title}</h2>
      {lead && <p>{lead}</p>}
    </div>
  );
}

/** Headline that writes itself in, one word at a time. */
function Words({ text, start = 0 }: { text: string; start?: number }) {
  return <>{text.split(' ').map((w, i) => <span key={i}><span className="lp-word" style={{ '--w': start + i } as CSSProperties}>{w}</span>{' '}</span>)}</>;
}

/** Counts up to its number the first time it scrolls into view. */
function CountUp({ to }: { to: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === 'undefined' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) { setN(to); return; }
    let raf = 0;
    const io = new IntersectionObserver(([e]) => {
      if (!e?.isIntersecting) return;
      io.disconnect();
      const t0 = performance.now();
      const tick = (t: number) => {
        const p = Math.min(1, (t - t0) / 1100);
        setN(Math.round(to * (1 - Math.pow(1 - p, 3))));
        if (p < 1) raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    });
    io.observe(el);
    return () => { io.disconnect(); cancelAnimationFrame(raf); };
  }, [to]);
  return <span ref={ref}>{n}</span>;
}

function Token({ symbol, chain, chainName }: { symbol: string; chain: string; chainName: string }) {
  return <span className="lp-token"><TokenIcon symbol={symbol} chain={chain} />{symbol}<small>on {chainName}</small></span>;
}

/* ---------- hero demo card ---------- */

interface Leg { amount: string; symbol: string; chain: string; chainName: string }
const DEMO: { tab: string; send: Leg; get: Leg }[] = [
  { tab: 'ETH → TRX', send: { amount: '1,250.00', symbol: 'USDC', chain: 'eth', chainName: 'Ethereum' }, get: { amount: '1,248.62', symbol: 'USDT', chain: 'tron', chainName: 'TRON' } },
  { tab: 'BNB → SOL', send: { amount: '500.00', symbol: 'USDT', chain: 'bsc', chainName: 'BNB Chain' }, get: { amount: '499.48', symbol: 'USDC', chain: 'sol', chainName: 'Solana' } },
  { tab: 'BASE → ARB', send: { amount: '2,400.00', symbol: 'USDC', chain: 'base', chainName: 'Base' }, get: { amount: '2,399.71', symbol: 'USDC', chain: 'arb', chainName: 'Arbitrum' } },
  { tab: 'POL → NEAR', send: { amount: '980.00', symbol: 'USDC', chain: 'pol', chainName: 'Polygon' }, get: { amount: '979.12', symbol: 'USDC', chain: 'near', chainName: 'NEAR' } },
];

/** An illustration, labelled DEMO: the figures are examples, the real quote is shown in the app. */
function DemoSwap() {
  const [i, setI] = useState(0);
  const [auto, setAuto] = useState(true);
  useEffect(() => {
    if (!auto) return;
    const t = setInterval(() => setI((n) => (n + 1) % DEMO.length), 4500);
    return () => clearInterval(t);
  }, [auto]);
  const d = DEMO[i]!;
  return (
    <div className="lp-quote lp-swap" aria-label="Example swap">
      <div className="lp-quote-head">
        <span className="lp-swap-title"><span className="lp-swap-ico"><Icon name="zap" size={16} /></span>One-click swap</span>
        <span className="lp-demo-tag">DEMO</span>
      </div>
      <div className="lp-tabs" role="tablist">
        {DEMO.map((r, n) => (
          <button key={r.tab} role="tab" aria-selected={n === i} className={n === i ? 'on' : ''} onClick={() => { setI(n); setAuto(false); }}>{r.tab}</button>
        ))}
      </div>
      <div key={i} className="lp-swap-body">
        <div className="lp-quote-box">
          <span className="lp-label">You send</span>
          <div className="lp-quote-amount"><strong>{d.send.amount}</strong><Token {...d.send} /></div>
        </div>
        <span className="lp-swap-arrow"><Icon name="arrowDown" size={16} /></span>
        <div className="lp-quote-box lp-get">
          <span className="lp-label">They receive</span>
          <div className="lp-quote-amount"><strong>{d.get.amount}</strong><Token {...d.get} /></div>
        </div>
        <dl className="lp-quote-details">
          <div><dt>Route</dt><dd>{d.send.chainName} → {d.get.chainName}</dd></div>
          <div><dt>Filled by</dt><dd>NEAR Intents solvers</dd></div>
          <div><dt>You confirm</dt><dd>1 transaction</dd></div>
        </dl>
      </div>
      <a className="lp-primary lp-swap-cta" href="#/swap"><Icon name="zap" size={18} />Swap in one click</a>
      <ol className="lp-swap-steps">
        <li><span>1</span>Intent signed</li>
        <li><span>2</span>Best quote locked</li>
        <li><span>3</span>Delivered on {d.get.chainName}</li>
      </ol>
      <p className="lp-swap-note">Example route for illustration. Live quotes are shown in the app.</p>
    </div>
  );
}

/* ---------- content ---------- */

const HOW: { icon: IconName; title: string; body: string }[] = [
  { icon: 'wallet', title: 'Connect your wallets', body: 'Connect the wallets you already use, on Solana, EVM chains or NEAR. SpendX reads what is in them. It never holds your keys.' },
  { icon: 'bars', title: 'See what you can spend', body: 'Every asset gets a Spendability Score from live NEAR Intents routes and CoinGecko market data, so you know what is ready to pay with.' },
  { icon: 'heart', title: 'Pay together, settle once', body: 'Share one invoice. Each person pays their part with their own crypto, and the merchant receives a single settlement.' },
];

const USUAL = ['Find a bridge that supports both chains', 'Buy gas on a network you have never used', 'Wait for the bridge, then swap again on arrival', 'Approve and sign across three or four apps', 'Ask the person you are paying which chain they use'];
const WITH = ['Pick a token and a destination chain', 'See one quote before you confirm', 'Approve a single transaction', 'Receive on the chain you choose', 'Share a payment link and let them pay with anything'];

const STEPS: { icon: IconName; title: string; body: (s: { networks: string; tokens: string }) => string }[] = [
  { icon: 'wallet', title: 'Choose what you send', body: (s) => `Pick any of ${s.tokens} tokens from the wallet you already use, on any of ${s.networks} networks.` },
  { icon: 'route', title: 'Choose what arrives', body: () => 'Select the destination chain and token, or paste the address you are paying. The full quote shows before you commit.' },
  { icon: 'sparkle', title: 'Confirm once', body: () => 'Approve a single transaction. Solvers compete to fill it, and the tokens land on the destination chain.' },
];

const ROUTES_MINI: [string, string, string, string][] = [['Ethereum', 'eth', 'Solana', 'sol'], ['Bitcoin', 'btc', 'NEAR', 'near'], ['TRON', 'tron', 'Base', 'base']];

const RECEIVE: { symbol: string; chain: string; chainName: string }[] = [
  { symbol: 'USDC', chain: 'base', chainName: 'Base' },
  { symbol: 'USDT', chain: 'tron', chainName: 'TRON' },
  { symbol: 'USDC', chain: 'sol', chainName: 'Solana' },
  { symbol: 'USDC', chain: 'near', chainName: 'NEAR' },
];
const PAY: { symbol: string; chain: string; chainName: string }[] = [
  { symbol: 'ETH', chain: 'arb', chainName: 'Arbitrum' },
  { symbol: 'SOL', chain: 'sol', chainName: 'Solana' },
  { symbol: 'BTC', chain: 'btc', chainName: 'Bitcoin' },
  { symbol: 'BNB', chain: 'bsc', chainName: 'BNB Chain' },
  { symbol: 'DOGE', chain: 'doge', chainName: 'Dogecoin' },
  { symbol: 'TON', chain: 'ton', chainName: 'TON' },
];

const AUDIENCE: { icon: IconName; title: string; body: string }[] = [
  { icon: 'briefcase', title: 'Freelancers and creators', body: 'Invoice clients anywhere in the world and get paid in the stablecoin you actually use.' },
  { icon: 'store', title: 'Shops and merchants', body: 'Accept whatever your customers hold and settle in one token, on one chain.' },
  { icon: 'heart', title: 'Friends and family', body: 'Split a bill or send support without first asking which chain anyone is on.' },
];

const INTENT_STEPS: { icon: IconName; title: string; body: string }[] = [
  { icon: 'pen', title: 'You sign an intent', body: 'Your swap or payment becomes one signed request: what you send, what should arrive and where.' },
  { icon: 'bars', title: 'Solvers compete', body: 'Market makers bid to fill it on price, speed and execution quality. The best offer that meets your terms wins.' },
  { icon: 'shield', title: 'It settles atomically', body: 'Execution is enforced by smart contracts on NEAR. A swap either completes in full or your funds are refunded.' },
  { icon: 'send', title: 'Tokens land where you chose', body: 'The requested tokens arrive at the destination address on the destination chain. You never touch a bridge.' },
];

const ORBIT: [string, string][] = [['btc', 'Bitcoin'], ['eth', 'Ethereum'], ['sol', 'Solana'], ['base', 'Base'], ['tron', 'TRON'], ['bsc', 'BNB Chain'], ['ton', 'TON'], ['arb', 'Arbitrum']];

const FAQ = [
  { q: 'What is SpendX?', a: 'SpendX shows you which crypto in your wallet you can actually spend, then helps you pay with it. Score your assets with Portfolio Intelligence, split one invoice across wallets with Smart Checkout, and swap, send or get paid across {networks} networks and {tokens} tokens. Payments settle through NEAR Intents.' },
  { q: 'What is the Spendability Index?', a: 'A score from 0 to 100 for each asset in your wallet, showing how practical it is to spend through SpendX. It weighs route access, conversion cost, liquidity, price stability and trading activity, using live NEAR Intents quotes and CoinGecko market data, and every point shows the number behind it. It measures how easy an asset is to spend, not whether it is a good investment.' },
  { q: 'What is Smart Checkout?', a: 'Smart Checkout lets several people pay one invoice together. The merchant creates it and shares the link, and each person pays their share with the crypto they already hold. The merchant receives a single settlement in the stablecoin they chose, and can offer a capped reward to steer which asset people pay with.' },
  { q: 'Where does the market data come from?', a: 'Prices, price history, liquidity and trading activity come from the CoinGecko API, and routes and quotes come from NEAR Intents. Wherever CoinGecko data is shown, it is credited.' },
  { q: 'What is NEAR Intents?', a: 'NEAR Intents is the network that quotes, routes and settles every payment. You sign what you want to happen, solvers compete to fill it, and the result is delivered to the address and chain you chose.' },
  { q: 'How do payment links work?', a: 'Ask for an exact amount on the network you prefer and share the link. Your customer opens it, connects a wallet and pays with whatever they hold. You follow the status, and you are paid in the token and on the chain you chose.' },
  { q: 'Which networks and tokens are supported?', a: 'Everything in the Networks list on this page, read live from the NEAR Intents catalog. When you pay, tokens that are not supported are greyed out with the reason.' },
  { q: 'Do I need gas on the destination chain?', a: 'You need a little of the coin of the network you pay from, to cover your wallet\'s normal transfer fee. A live quote shows the estimated cost, the guaranteed minimum you receive and the estimated time before you commit.' },
  { q: 'What happens if a swap cannot be completed?', a: 'It is refunded to the address you paid from, and SpendX shows the refund on the payment.' },
  { q: 'Does SpendX ever hold my funds or keys?', a: 'No. Your wallet shows a single transaction and you approve it yourself. SpendX never asks for your private keys or seed phrase.' },
  { q: 'Is this real money?', a: 'Yes. SpendX works on live networks, so every transfer moves real tokens. Check the quote before you approve, and start with a small amount if it is your first time.' },
  { q: 'Do I need an account?', a: 'No sign-up. To create payment links you sign in by signing a plain text message with your wallet, which is not a transaction and costs nothing. The person paying just opens the link and connects a wallet.' },
];

// Which networks and tokens to show first. Anything else in the live catalog follows, and the rest are counted in "+N more".
const CHAIN_ORDER = ['btc', 'eth', 'sol', 'near', 'base', 'arb', 'bsc', 'tron', 'ton', 'pol', 'op', 'avax', 'xrp', 'doge', 'sui', 'aptos', 'cardano', 'stellar', 'zec', 'ltc', 'starknet', 'gnosis', 'bera'];
const POPULAR: [string, string][] = [['USDC', 'base'], ['USDT', 'tron'], ['BTC', 'btc'], ['ETH', 'eth'], ['SOL', 'sol'], ['NEAR', 'near'], ['BNB', 'bsc'], ['XRP', 'xrp'], ['TRX', 'tron'], ['TON', 'ton'], ['DOGE', 'doge'], ['ZEC', 'zec'], ['SUI', 'sui'], ['ADA', 'cardano'], ['AVAX', 'avax'], ['POL', 'pol'], ['APT', 'aptos'], ['LTC', 'ltc']];
const TILE_COUNT = 23;

function orderChains(chains: CatalogChain[]): CatalogChain[] {
  const rank = (c: CatalogChain) => { const r = CHAIN_ORDER.indexOf(c.blockchain); return r === -1 ? CHAIN_ORDER.length : r; };
  return [...chains].sort((a, b) => rank(a) - rank(b));
}

/* ---------- payment-link demo ---------- */

function PaymentDemo() {
  const [r, setR] = useState(0);
  const [p, setP] = useState(0);
  const recv = RECEIVE[r]!;
  const pay = PAY[p]!;
  return (
    <div className="lp-pl-card lp-reveal" style={idx(1)}>
      <div className="lp-pl-head">
        <span className="lp-pl-avatar">AS</span>
        <div><strong>Amara Studio</strong><small>Brand design, final invoice</small></div>
        <span className="lp-pl-tag"><Icon name="link" size={14} />Payment link</span>
      </div>
      <div className="lp-pl-amount">
        <span className="lp-label">Amount requested</span>
        <div><strong>250.00</strong><em>USDC</em></div>
        <span className="lp-pl-lands"><ChainIcon chain="base" small />Lands on Base</span>
      </div>
      <span className="lp-label lp-pl-cap">You want to receive</span>
      <div className="lp-pl-grid">
        {RECEIVE.map((o, n) => (
          <button key={o.symbol + o.chain} className={n === r ? 'on' : ''} onClick={() => setR(n)}>
            <TokenIcon symbol={o.symbol} chain={o.chain} /><span>{o.symbol}<small>on {o.chainName}</small></span>
          </button>
        ))}
      </div>
      <span className="lp-label lp-pl-cap">They pay with</span>
      <div className="lp-pl-chips">
        {PAY.map((o, n) => (
          <button key={o.symbol + o.chain} className={n === p ? 'on' : ''} onClick={() => setP(n)}>
            <TokenIcon symbol={o.symbol} chain={o.chain} small />{o.symbol}<small>on {o.chainName}</small>
          </button>
        ))}
      </div>
      <p key={`${r}-${p}`} className="lp-pl-result"><span><Icon name="check" size={14} /></span><span>They pay with <b>{pay.symbol} on {pay.chainName}</b>. You receive <b>250.00 {recv.symbol} on {recv.chainName}</b>.</span></p>
    </div>
  );
}

/* ---------- shared motion helpers ---------- */

const reducedMotion = () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/** True once the element has scrolled into view, and stays true. Without IntersectionObserver it is simply true. */
function useInView<T extends HTMLElement>(): [RefObject<T>, boolean] {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const el = ref.current;
    if (!el || seen) return;
    const io = new IntersectionObserver(([e]) => { if (e?.isIntersecting) { setSeen(true); io.disconnect(); } }, { threshold: 0.25 });
    io.observe(el);
    return () => io.disconnect();
  }, [seen]);
  return [ref, seen];
}

/** Walks a story step by step (0..last) while `on`, rests on the last step, then starts over. With "reduce motion" it just shows the finished story. */
function useStory(last: number, on: boolean, ms = 1500, hold = 3200): number {
  const [s, setS] = useState(reducedMotion() ? last : 0);
  useEffect(() => {
    if (!on || reducedMotion()) return;
    const t = setTimeout(() => setS((v) => (v >= last ? 0 : v + 1)), s >= last ? hold : ms);
    return () => clearTimeout(t);
  }, [on, s, last, ms, hold]);
  return s;
}

/* ---------- hero card: "What can I actually spend?" ---------- */

/** Illustration only, labelled SAMPLE WALLET: the figures are invented to show the layout. */
const HERO_TILES: { symbol: string; chain: string; score: number; label: string; tone: 'high' | 'good' | 'off' }[] = [
  { symbol: 'SOL', chain: 'sol', score: 95, label: 'Ready to spend', tone: 'high' },
  { symbol: 'USDC', chain: 'base', score: 90, label: 'Ready to spend', tone: 'high' },
  { symbol: 'ETH', chain: 'eth', score: 78, label: 'Good', tone: 'good' },
  { symbol: 'JUP', chain: 'sol', score: 31, label: 'No route yet', tone: 'off' },
];

function HeroSpend() {
  return (
    <div className="lp-quote lp-spend" aria-label="Example spendability scores">
      <div className="lp-quote-head">
        <span className="lp-swap-title"><span className="lp-swap-ico"><Icon name="bars" size={16} /></span>Spendability</span>
        <span className="lp-demo-tag">SAMPLE WALLET</span>
      </div>
      <h3 className="lp-spend-q">What can I <em>actually</em> spend?</h3>
      <ul className="lp-spend-grid">
        {HERO_TILES.map((t) => (
          <li key={t.symbol} className={`lp-spend-tile ${t.tone}`}>
            <TokenIcon symbol={t.symbol} chain={t.chain} />
            <b>{t.symbol}</b>
            <strong>{t.score}</strong>
            <small>{t.label}</small>
          </li>
        ))}
      </ul>
      <dl className="lp-quote-details">
        <div><dt>Portfolio value</dt><dd>$18,478.40</dd></div>
        <div><dt>Ready to spend</dt><dd>$17,845.90</dd></div>
        <div><dt>No route yet</dt><dd>1 asset</dd></div>
      </dl>
      <p className="lp-swap-note">Sample wallet for illustration. Your own scores come from live routes and market data.</p>
    </div>
  );
}

/* ---------- "Meet the new SpendX" and the powered-by strip ---------- */

function NewFeatures() {
  return (
    <section className="lp-section lp-new" id="new" aria-label="What is new">
      <div className="lp-new-top lp-reveal">
        <Badge>New in SpendX</Badge>
        <h2>Meet the new SpendX</h2>
      </div>
      <div className="lp-new-grid">
        <article className="lp-card lp-new-card lp-reveal">
          <span className="lp-new-n">01</span>
          <h3>Portfolio Intelligence</h3>
          <div className="lp-new-body">
            <span className="lp-new-gauge" aria-hidden="true"><svg viewBox="0 0 48 48"><circle className="t" cx="24" cy="24" r="19" /><circle className="f" cx="24" cy="24" r="19" strokeDasharray={`${2 * Math.PI * 19 * 0.82} 999`} transform="rotate(-90 24 24)" /></svg><b>82</b></span>
            <p>Know how much of your crypto you can spend.</p>
          </div>
          <button className="lp-new-more" onClick={() => scrollToSection('intelligence')}>See how it works<Icon name="chevron" size={14} /></button>
        </article>
        <article className="lp-card lp-new-card lp-reveal" style={idx(1)}>
          <span className="lp-new-n">02</span>
          <h3>Smart Checkout</h3>
          <div className="lp-new-body col">
            <div className="lp-new-bar"><b>$199</b><span>/ $200</span></div>
            <i className="lp-new-track" aria-hidden="true"><u style={{ width: '99.5%' }} /></i>
            <p>One invoice. Many wallets.</p>
          </div>
          <button className="lp-new-more" onClick={() => scrollToSection('smart-checkout')}>See how it works<Icon name="chevron" size={14} /></button>
        </article>
      </div>
    </section>
  );
}

function PoweredBy() {
  return (
    <ul className="lp-trio lp-reveal" aria-label="Powered by">
      <li><a href={COINGECKO_URL} target="_blank" rel="noopener noreferrer"><span className="lp-trio-ico cg"><img src="/icons/coingecko.png" alt="" width="40" height="40" draggable={false} /></span><div><strong>CoinGecko API</strong><small>Market intelligence</small></div></a></li>
      <li><span className="lp-trio-ico"><ChainIcon chain="sol" /></span><div><strong>Solana</strong><small>Wallets and blockchain assets</small></div></li>
      <li><span className="lp-trio-ico"><ChainIcon chain="near" /></span><div><strong>NEAR Intents</strong><small>Cross-chain payment execution</small></div></li>
    </ul>
  );
}

/* ---------- Portfolio Intelligence showcase ---------- */

type Tone = 'high' | 'good' | 'fair' | 'low';
const toneOf = (n: number): Tone => (n >= 85 ? 'high' : n >= 60 ? 'good' : n >= 40 ? 'fair' : 'low');
const TONE_LABEL: Record<Tone, string> = { high: 'High', good: 'Good', fair: 'Fair', low: 'Low' };

/** Illustration only, labelled SAMPLE WALLET: every figure is invented to show the layout. The real score is calculated in the app from live routes and market data. */
interface SampleAsset { symbol: string; chain: string; chainName: string; qty: string; price: string; usd: string; score: number; factors: (number | null)[]; checks: [boolean, string][] }
const FACTORS: { label: string; source: string }[] = [
  { label: 'Route access', source: 'NEAR Intents' },
  { label: 'Conversion cost', source: 'NEAR Intents' },
  { label: 'Market liquidity', source: 'CoinGecko' },
  { label: 'Trading activity', source: 'CoinGecko' },
  { label: 'Price stability', source: 'CoinGecko' },
];
const SAMPLE_WALLET: SampleAsset[] = [
  { symbol: 'SOL', chain: 'sol', chainName: 'Solana', qty: '32.5', price: '$142.00', usd: '$4,615.00', score: 95, factors: [100, 92, 96, 94, 88], checks: [[true, 'Payment route available'], [true, 'Deep market liquidity'], [true, 'Low conversion cost']] },
  { symbol: 'ETH', chain: 'eth', chainName: 'Ethereum', qty: '2.8', price: '$3,050.00', usd: '$8,540.00', score: 78, factors: [88, 60, 90, 80, 55], checks: [[true, 'Payment route available'], [true, 'Deep market liquidity'], [false, 'Price swings more than most']] },
  { symbol: 'USDC', chain: 'base', chainName: 'Base', qty: '3,200', price: '$1.00', usd: '$3,200.00', score: 90, factors: [100, 70, 88, 70, 98], checks: [[true, 'Payment route available'], [true, 'Very stable price'], [true, 'Low conversion cost']] },
  { symbol: 'NEAR', chain: 'near', chainName: 'NEAR', qty: '410', price: '$2.85', usd: '$1,168.50', score: 81, factors: [95, 80, 75, 70, 70], checks: [[true, 'Payment route available'], [true, 'Good market liquidity'], [true, 'Steady trading activity']] },
  { symbol: 'WIF', chain: 'sol', chainName: 'Solana', qty: '520', price: '$0.62', usd: '$322.40', score: 77, factors: [90, 75, 70, 85, 58], checks: [[true, 'Payment route available'], [true, 'Market data available'], [false, 'Volatile price']] },
  { symbol: 'JUP', chain: 'sol', chainName: 'Solana', qty: '1,150', price: '$0.55', usd: '$632.50', score: 31, factors: [null, null, 70, 65, 45], checks: [[false, 'No payment route yet'], [true, 'Market data available'], [false, 'Not spendable today']] },
];
const SAMPLE_ALL = { score: 82, factors: [88, 78, 84, 80, 72] as (number | null)[], checks: [[true, '5 of 6 assets have a payment route'], [true, 'Deep liquidity on your largest holdings'], [false, 'JUP has market data but no route yet']] as [boolean, string][] };

function Gauge({ score }: { score: number }) {
  const r = 78, C = 2 * Math.PI * r, arc = C * 0.75;
  return (
    <div className={`lp-ix-gauge ${toneOf(score)}`}>
      <svg viewBox="0 0 200 200" aria-hidden="true">
        <circle className="t" cx="100" cy="100" r={r} strokeDasharray={`${arc} ${C}`} transform="rotate(135 100 100)" />
        <circle className="f" cx="100" cy="100" r={r} strokeDasharray={`${arc * (score / 100)} ${C}`} transform="rotate(135 100 100)" />
      </svg>
      <div><strong>{score}</strong><span>out of 100</span></div>
    </div>
  );
}

function IntelligenceShowcase() {
  const [sel, setSel] = useState<number>(-1); // -1 = whole portfolio
  const a = sel >= 0 ? SAMPLE_WALLET[sel]! : null;
  const score = a ? a.score : SAMPLE_ALL.score;
  const factors = a ? a.factors : SAMPLE_ALL.factors;
  const checks = a ? a.checks : SAMPLE_ALL.checks;
  const tone = toneOf(score);
  return (
    <div className="lp-ixs lp-reveal" style={idx(1)}>
      <div className="lp-pl-card lp-ixs-list">
        <div className="lp-ix-top"><span className="lp-label">Total portfolio value</span><span className="lp-demo-tag">SAMPLE WALLET</span></div>
        <button className={sel === -1 ? 'lp-ixs-total on' : 'lp-ixs-total'} onClick={() => setSel(-1)} aria-pressed={sel === -1}>$18,478.40<small>Whole portfolio</small></button>
        <ul>
          {SAMPLE_WALLET.map((x, k) => (
            <li key={x.symbol}>
              <button className={sel === k ? 'on' : ''} onClick={() => setSel(k)} aria-pressed={sel === k}>
                <TokenIcon symbol={x.symbol} chain={x.chain} />
                <span><b>{x.symbol}</b><small>{x.chainName}</small></span>
                <span className="r"><b>{x.usd}</b><small>{x.qty} × {x.price}</small></span>
              </button>
            </li>
          ))}
        </ul>
        <p className="lp-ixs-hint">Select an asset to see why it scores the way it does.</p>
      </div>
      <div className="lp-pl-card lp-ixs-score">
        <div className="lp-ix-top"><strong>{a ? `${a.symbol} on ${a.chainName}` : 'Spendability Score'}</strong><span className={`lp-ixs-tag ${tone}`}>{TONE_LABEL[tone]}</span></div>
        <div className="lp-ixs-score-body">
          <Gauge score={score} />
          <ul className="lp-ixs-factors">
            {FACTORS.map((f, k) => {
              const v = factors[k] ?? null;
              return (
                <li key={f.label}>
                  <div><span>{f.label}</span><em>{f.source}</em></div>
                  <i><u className={v === null ? 'none' : toneOf(v)} style={{ width: `${v ?? 0}%` }} /></i>
                </li>
              );
            })}
          </ul>
        </div>
        <ul className="lp-ixs-checks">
          {checks.map(([ok, text]) => <li key={text} className={ok ? 'ok' : 'no'}><Icon name={ok ? 'check' : 'xCircle'} size={15} />{text}</li>)}
        </ul>
        <p className="lp-swap-note">Calculated by SpendX from live payment routes plus market data. It measures how easy an asset is to spend, not whether it is a good investment.</p>
      </div>
    </div>
  );
}

/* ---------- Smart Checkout story ---------- */

/** Illustration only, labelled SAMPLE INVOICE: names and amounts are made up. */
const CONTRIBUTORS: { name: string; amount: number; symbol: string; chain: string; chainName: string }[] = [
  { name: 'Amina', amount: 50, symbol: 'SOL', chain: 'sol', chainName: 'Solana' },
  { name: 'Wanjiru', amount: 40, symbol: 'USDC', chain: 'sol', chainName: 'Solana' },
  { name: 'Brian', amount: 60, symbol: 'ETH', chain: 'base', chainName: 'Base' },
  { name: 'Kip', amount: 50, symbol: 'USDC', chain: 'eth', chainName: 'Ethereum' },
];
const money = (n: number) => `$${n.toFixed(2)}`;

function Contributor({ c, step, k }: { c: (typeof CONTRIBUTORS)[number]; step: number; k: number }) {
  const done = step > k;
  const live = step === k;
  return (
    <div className={done ? 'lp-sc-who done' : live ? 'lp-sc-who live' : 'lp-sc-who'}>
      <span className="lp-sc-name">{c.name}</span>
      <div className="lp-sc-asset"><TokenIcon symbol={c.symbol} chain={c.chain} /><div><strong>{money(c.amount)}</strong><small>{c.symbol} on {c.chainName}</small></div></div>
      <span className="lp-sc-state">{done ? <><Icon name="check" size={13} />Confirmed</> : live ? 'Connecting…' : 'Invited'}</span>
    </div>
  );
}

function CheckoutStory() {
  const [ref, seen] = useInView<HTMLDivElement>();
  const step = useStory(CONTRIBUTORS.length, seen);
  const paid = CONTRIBUTORS.slice(0, step).reduce((n, c) => n + c.amount, 0);
  const full = step >= CONTRIBUTORS.length;
  return (
    <div ref={ref} className="lp-sc lp-reveal" style={idx(1)} aria-label="Example shared invoice">
      <div className="lp-sc-side">
        <Contributor c={CONTRIBUTORS[0]!} step={step} k={0} />
        <Contributor c={CONTRIBUTORS[1]!} step={step} k={1} />
      </div>
      <div className={full ? 'lp-pl-card lp-sc-main paid' : 'lp-pl-card lp-sc-main'}>
        <div className="lp-ix-top"><span className="lp-label">Invoice · Café Kilimani</span><span className="lp-demo-tag">SAMPLE INVOICE</span></div>
        {full ? (
          <div className="lp-sc-paid" role="status">
            <span><Icon name="check" size={28} /></span>
            <strong>$200.00 <em>PAID</em></strong>
            <small>Invoice successfully fulfilled.</small>
          </div>
        ) : (
          <>
            <div className="lp-sc-total"><strong>{money(paid)}</strong><span>/ $200.00</span></div>
            <i className="lp-sc-track" aria-hidden="true"><u style={{ width: `${paid / 2}%` }} /></i>
          </>
        )}
        <p className="lp-sc-recv">Receiving <TokenIcon symbol="USDC" chain="base" small />USDC on Base</p>
        <ul className="lp-sc-log">
          {CONTRIBUTORS.slice(0, step).map((c) => (
            <li key={c.name}><TokenIcon symbol={c.symbol} chain={c.chain} small /><span><b>{c.name}</b><small>{c.symbol} on {c.chainName}</small></span><em>+{money(c.amount)}</em></li>
          ))}
          {step === 0 && <li className="idle">Waiting for the first contribution…</li>}
        </ul>
      </div>
      <div className="lp-sc-side">
        <Contributor c={CONTRIBUTORS[2]!} step={step} k={2} />
        <Contributor c={CONTRIBUTORS[3]!} step={step} k={3} />
      </div>
    </div>
  );
}

function IncentiveDemo() {
  const [on, setOn] = useState(true);
  const [pick, setPick] = useState(0);
  const OPTS: { symbol: string; chain: string; chainName: string }[] = [
    { symbol: 'SOL', chain: 'sol', chainName: 'Solana' },
    { symbol: 'USDC', chain: 'sol', chainName: 'Solana' },
    { symbol: 'ETH', chain: 'base', chainName: 'Base' },
    { symbol: 'USDC', chain: 'eth', chainName: 'Ethereum' },
  ];
  return (
    <div className="lp-inc lp-reveal">
      <div className="lp-pl-card">
        <span className="lp-label">Merchant · Payment incentive</span>
        <div className="lp-inc-row">
          <div><strong>Reward a payment asset</strong><small>Applied before the contributor approves, with a budget cap.</small></div>
          <button role="switch" aria-checked={on} aria-label="Reward a payment asset" className={on ? 'lp-switch on' : 'lp-switch'} onClick={() => setOn(!on)}><i /></button>
        </div>
        <p className={on ? 'lp-inc-offer on' : 'lp-inc-offer'} aria-live="polite">{on ? <>Pay with SOL.<br /><em>Get 3% off.</em></> : <>Rewards are off.<br /><em>Pay with anything.</em></>}</p>
      </div>
      <div className="lp-pl-card">
        <span className="lp-label">Contributor · Choose how to pay</span>
        <ul className="lp-inc-opts">
          {OPTS.map((o, k) => (
            <li key={o.symbol + o.chain}>
              <button className={pick === k ? 'on' : ''} onClick={() => setPick(k)} aria-pressed={pick === k}>
                <TokenIcon symbol={o.symbol} chain={o.chain} small /><span><b>{o.symbol}</b> on {o.chainName}</span>
                {on && k === 0 && <em>3% off</em>}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/* ---------- Intelligent routing on NEAR Intents ---------- */

const ROUTE_STEPS = ['Wallet asset detection', 'Available payment routes', 'Conversion quote', 'Estimated fees', 'Contributor approval', 'Payment execution'];
const ROUTE_NOTES = ['Reading the assets in the connected wallet.', 'Checking which assets have a live route.', 'Asking NEAR Intents solvers for a quote.', 'Showing the fees before anything moves.', 'The contributor approves one transaction.', 'Solvers deliver USDC to the merchant on Base.'];
const ROUTE_WALLET: { symbol: string; chain: string; chainName: string; ok: boolean }[] = [
  { symbol: 'SOL', chain: 'sol', chainName: 'Solana', ok: true },
  { symbol: 'USDC', chain: 'sol', chainName: 'Solana', ok: true },
  { symbol: 'ETH', chain: 'base', chainName: 'Base', ok: true },
  { symbol: 'USDC', chain: 'eth', chainName: 'Ethereum', ok: true },
  { symbol: 'JUP', chain: 'sol', chainName: 'Solana', ok: false },
];

function RoutingDemo() {
  const [ref, seen] = useInView<HTMLDivElement>();
  const step = useStory(ROUTE_STEPS.length - 1, seen, 1700, 3600);
  return (
    <div ref={ref} className="lp-rt lp-reveal" style={idx(1)} aria-label="Example payment route">
      <ol className="lp-rt-steps">
        {ROUTE_STEPS.map((s, k) => <li key={s} className={k < step ? 'done' : k === step ? 'cur' : ''}><i aria-hidden="true" /><span>{k < step ? <Icon name="check" size={12} /> : null}{s}</span></li>)}
      </ol>
      <div className="lp-rt-map">
        <div className="lp-pl-card lp-rt-wallet">
          <span className="lp-label">Connected wallet</span>
          <ul>
            {ROUTE_WALLET.map((w) => (
              <li key={w.symbol + w.chain} className={step >= 1 ? (w.ok ? 'ok' : 'no') : ''}>
                <TokenIcon symbol={w.symbol} chain={w.chain} small /><span><b>{w.symbol}</b> <small>{w.chainName}</small></span>
                <em>{step >= 1 ? (w.ok ? 'Route available' : 'No route yet') : 'Checking…'}</em>
              </li>
            ))}
          </ul>
        </div>
        <div className={step >= 2 ? 'lp-rt-link on' : 'lp-rt-link'} aria-hidden="true"><i /></div>
        <div className={step >= 2 ? 'lp-rt-hub on' : 'lp-rt-hub'}><span><ChainIcon chain="near" /></span><strong>NEAR Intents</strong></div>
        <div className={step >= 5 ? 'lp-rt-link on' : 'lp-rt-link'} aria-hidden="true"><i /></div>
        <div className={step >= 5 ? 'lp-pl-card lp-rt-merchant on' : 'lp-pl-card lp-rt-merchant'}>
          <span className="lp-label">Merchant receives</span>
          <div><TokenIcon symbol="USDC" chain="base" /><strong>USDC</strong><small>on Base</small></div>
        </div>
      </div>
      <p className="lp-rt-note" aria-live="off">{ROUTE_NOTES[step]}</p>
    </div>
  );
}

/* ---------- page ---------- */

export function Landing() {
  const [chains, setChains] = useState<CatalogChain[] | null>(null);
  const [assistant, setAssistant] = useState(false);
  const [open, setOpen] = useState(0);
  useEffect(() => {
    api.catalog().then((c) => setChains(c.chains)).catch(() => setChains([]));
    api.config().then((c) => setAssistant(c.assistant)).catch(() => setAssistant(false));
  }, []);
  const stats = chains && chains.length ? catalogStats(chains) : null;
  const ordered = chains ? orderChains(chains) : null;
  const tiles = ordered ? ordered.slice(0, TILE_COUNT) : null;
  const moreNetworks = stats ? Math.max(0, stats.networks - TILE_COUNT) : 0;
  const popular = chains ? POPULAR.filter(([sym]) => chains.some((c) => c.tokens.some((t) => t.symbol.toUpperCase() === sym))) : [];
  const moreTokens = stats ? Math.max(0, stats.tokens - popular.length) : 0;
  const n = stats ? String(stats.networks) : 'all';
  const t = stats ? String(stats.tokens) : 'all';

  // Scroll reveal: elements marked .lp-reveal fade up once as they enter the screen. Without JavaScript, or with
  // "reduce motion" on, nothing is hidden (the hiding rule only applies under .lp-js, see landing.css).
  useEffect(() => {
    const root = document.documentElement;
    if (typeof IntersectionObserver === 'undefined' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    root.classList.add('lp-js');
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); }
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.12 });
    document.querySelectorAll('.lp-reveal:not(.in)').forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [assistant, chains]); // network tiles and the assistant card mount after their data loads, so look for new .lp-reveal elements then
  useEffect(() => () => document.documentElement.classList.remove('lp-js'), []);

  return (
    <>
      {/* ---- 1. The new SpendX comes first: the hero is about what you can spend ---- */}
      <section className="lp-hero">
        <div className="lp-hero-glow" aria-hidden="true" />
        <div className="lp-hero-copy">
          <h1><Words text="Know what you can spend." /><br /><span className="lp-accent"><Words text="Find smarter ways to pay." start={5} /></span></h1>
          <div className="lp-actions">
            <a className="lp-primary" href="#/portfolio">Check what I can spend</a>
            <button className="lp-secondary" onClick={() => scrollToSection('smart-checkout')}>See Smart Checkout</button>
          </div>
        </div>
        <div className="lp-hero-visual">
          <HeroSpend />
          <div className="lp-float-chip" aria-hidden="true"><span><Icon name="check" size={16} /></span><div><small>Invoice funded by 4 wallets</small><strong>$200.00 USDC on Base</strong></div></div>
        </div>
      </section>

      <NewFeatures />
      <PoweredBy />

      {/* ---- 2. Portfolio Intelligence ---- */}
      <section className="lp-section" id="intelligence">
        <SectionHead long badge="Portfolio Intelligence" title="Understand the real-world spending potential of your crypto." />
        <IntelligenceShowcase />
        <div className="lp-ixs-foot lp-reveal">
          <p><strong>Portfolio value ≠ spending ability.</strong> SOL has a live payment route, deep liquidity and a low conversion cost. JUP has market data, but no payment route yet, so it cannot be spent today.</p>
          <div className="lp-ixs-foot-end"><CoinGeckoCredit className="lp-ixs-credit" /><a className="lp-primary" href="#/portfolio">See my Portfolio Intelligence</a></div>
        </div>
      </section>

      {/* ---- 3. Smart Checkout ---- */}
      <section className="lp-section" id="smart-checkout">
        <SectionHead long badge="Smart Checkout" title="One invoice. Multiple wallets. Different chains. One payment." />
        <CheckoutStory />
        <ul className="lp-sc-points lp-reveal">
          <li><span><Icon name="link" size={18} /></span><div><strong>Create one invoice</strong><small>Set the amount and what you want to receive, then share the payment link.</small></div></li>
          <li><span><Icon name="wallet" size={18} /></span><div><strong>Bring your wallets together</strong><small>Each person connects their own wallet and pays their share in dollars.</small></div></li>
          <li><span><Icon name="check" size={18} /></span><div><strong>Settled once</strong><small>The merchant sees every contribution and receives a single settlement.</small></div></li>
        </ul>
        <div className="lp-head lp-head-long lp-head-mid lp-reveal"><Badge>Merchant incentives</Badge><h2>Smarter payment choices. <span className="lp-accent">Better incentives.</span></h2></div>
        <IncentiveDemo />
        <div className="lp-actions lp-center lp-reveal">
          <a className="lp-primary" href="#/invoices">Try Smart Checkout</a>
          <a className="lp-secondary" href="#/invoices">Join a payment</a>
        </div>
      </section>

      {/* ---- 4. Intelligent routing ---- */}
      <section className="lp-section" id="routing">
        <SectionHead long badge="Intelligent payment routing" title="Cross-chain payment routing powered by NEAR Intents." />
        <RoutingDemo />
      </section>

      {/* ---- 5. How it works (the new flow) ---- */}
      <section className="lp-section" id="how">
        <SectionHead long badge="How it works" title="SpendX turns the crypto you hold into money you can spend. CoinGecko shows how it trades, NEAR Intents finds the way to pay." />
        <ol className="lp-steps">
          {HOW.map((s, k) => (
            <li key={s.title} className="lp-card lp-reveal" style={idx(k)}>
              <div className="lp-step-top"><span className="lp-card-ico"><Icon name={s.icon} size={20} /></span><span className="lp-step-n">0{k + 1}</span></div>
              <h3>{s.title}</h3>
              <p>{s.body}</p>
            </li>
          ))}
        </ol>
      </section>

      {/* ---- 6. The foundation: everything SpendX already did ---- */}
      <section className="lp-stats lp-reveal" aria-label="Coverage">
        <div><strong>{stats ? <CountUp to={stats.networks} /> : <Skeleton w="48px" h="40px" />}</strong><span>Networks</span></div>
        <div><strong>{stats ? <CountUp to={stats.tokens} /> : <Skeleton w="64px" h="40px" />}</strong><span>Tokens</span></div>
        <div><strong><CountUp to={1} /></strong><span>Click to cross</span></div>
      </section>

      <div className="lp-ticker lp-reveal" aria-label="Supported networks">
        <p>One app across {n} networks and {t} tokens</p>
        {tiles && (
          <div className="lp-ticker-viewport">
            <ul className="lp-ticker-track">
              {[...tiles, ...tiles].map((c, k) => <li key={c.blockchain + k} aria-hidden={k >= tiles.length}><ChainIcon chain={c.blockchain} small />{chainLabel(c.blockchain)}</li>)}
            </ul>
          </div>
        )}
      </div>

      <section className="lp-section lp-pl" id="swap">
        <div className="lp-pl-copy lp-reveal">
          <Badge>One-click swap</Badge>
          <h2>Still the fastest way to cross chains.</h2>
          <ul>
            {STEPS.map((s) => (
              <li key={s.title}><span><Icon name={s.icon} size={18} /></span><div><strong>{s.title}</strong><small>{s.body({ networks: n, tokens: t })}</small></div></li>
            ))}
          </ul>
          <a className="lp-primary" href="#/swap">Open Swap</a>
        </div>
        <div className="lp-reveal" style={idx(1)}><DemoSwap /></div>
      </section>

      <section className="lp-section" id="difference">
        <SectionHead badge="The difference" title="Cross-chain used to take five tabs. Now it takes one click." />
        <div className="lp-compare">
          <article className="lp-card lp-reveal">
            <h3><span className="lp-card-ico"><Icon name="tabs" size={18} /></span>The usual way</h3>
            <ul>{USUAL.map((x) => <li key={x}><Icon name="xCircle" size={18} />{x}</li>)}</ul>
          </article>
          <article className="lp-card lp-card-hot lp-reveal" style={idx(1)}>
            <h3><span className="lp-card-ico logo"><LogoMark scale={0.8} /></span>With SpendX</h3>
            <ul>{WITH.map((x) => <li key={x}><Icon name="check" size={18} />{x}</li>)}</ul>
          </article>
        </div>
      </section>

      <section className="lp-section" id="why">
        <SectionHead badge="Why SpendX" title="Everything cross-chain should have been from the start." />
        <div className="lp-bento">
          <article className="lp-card lp-b-main lp-reveal">
            <div>
              <span className="lp-card-ico"><Icon name="zap" size={20} /></span>
              <h3>One click, every chain</h3>
              <p>Swap and send across {n} networks without hunting for a bridge, switching apps or signing five times. Pick a destination and confirm once.</p>
            </div>
            <ul className="lp-mini-routes" aria-hidden="true">
              {ROUTES_MINI.map(([a, ac, b, bc], k) => (
                <li key={a} style={idx(k)}><span><ChainIcon chain={ac} small />{a}</span><em>1 click</em><span>{b}<ChainIcon chain={bc} small /></span></li>
              ))}
            </ul>
          </article>
          <article className="lp-card lp-b-tokens lp-reveal" style={idx(1)}>
            <span className="lp-card-ico"><Icon name="coins" size={20} /></span>
            <h3>{t} tokens, one app</h3>
            <p>Stablecoins, blue chips and the native coins of every supported network, ready to swap, send or receive.</p>
            <div className="lp-stack" aria-hidden="true">
              {POPULAR.slice(0, 6).map(([s, c]) => <TokenIcon key={s} symbol={s} chain={c} />)}
              {stats && <span className="lp-stack-more">+{Math.max(0, stats.tokens - 6)}</span>}
            </div>
          </article>
          <article className="lp-card lp-reveal"><span className="lp-card-ico"><Icon name="bars" size={20} /></span><h3>Sharp quotes, automatically</h3><p>Solvers compete on price, speed and execution for every swap, so you never compare bridges by hand.</p></article>
          <article className="lp-card lp-reveal" style={idx(1)}><span className="lp-card-ico"><Icon name="undo" size={20} /></span><h3>Complete or refunded</h3><p>Swaps execute atomically through NEAR Intents. If one cannot be filled, your funds are returned automatically.</p></article>
          <article className="lp-card lp-reveal" style={idx(2)}><span className="lp-card-ico"><Icon name="shield" size={20} /></span><h3>Your wallet, your keys</h3><p>Non-custodial from start to finish. Connect the wallet you already use and approve every transaction yourself.</p></article>
          {assistant && (
            <article className="lp-card lp-b-wide lp-reveal">
              <span className="lp-card-ico"><Icon name="sparkle" size={20} /></span>
              <div><h3>Describe it in a sentence</h3><p>Type "10 SOL to USDC on Base" and SpendX fills in the form. You review it and approve in your own wallet.</p></div>
              <a className="lp-link" href="#/swap">Try it<Icon name="chevron" size={16} /></a>
            </article>
          )}
        </div>
      </section>

      <section className="lp-section lp-pl lp-flip" id="payments">
        <div className="lp-pl-copy lp-reveal">
          <Badge>Payment links</Badge>
          <h2>Get paid on your chain, whatever they hold.</h2>
          <ul>
            <li><span><Icon name="link" size={18} /></span><div><strong>Create your link</strong><small>Choose the token and the network you want to be paid in.</small></div></li>
            <li><span><Icon name="send" size={18} /></span><div><strong>Share it anywhere</strong><small>Drop it in a chat, an invoice, an email or your bio.</small></div></li>
            <li><span><Icon name="check" size={18} /></span><div><strong>Get paid your way</strong><small>They pay with any token on any of {n} networks. You receive it in the token and chain you chose.</small></div></li>
          </ul>
          <a className="lp-primary" href="#/merchant">Create a payment link</a>
        </div>
        <PaymentDemo />
      </section>

      <section className="lp-section lp-audience">
        <p className="lp-eyebrow lp-reveal">Made for anyone who gets paid in crypto</p>
        <div className="lp-audience-grid">
          {AUDIENCE.map((a, k) => (
            <article key={a.title} className="lp-card lp-reveal" style={idx(k)}><span className="lp-card-ico"><Icon name={a.icon} size={20} /></span><h3>{a.title}</h3><p>{a.body}</p></article>
          ))}
        </div>
      </section>

      <section className="lp-section lp-intents" id="built-on">
        <div className="lp-orbit lp-reveal" aria-hidden="true">
          <div className="lp-ring r1" /><div className="lp-ring r2" /><div className="lp-ring r3" />
          <div className="lp-orbit-spin">
            {ORBIT.map(([c, label], k) => (
              <div key={c} className="lp-spoke" style={{ '--a': `${k * 45}deg` } as CSSProperties}>
                <div className="lp-orbit-node"><div><ChainIcon chain={c} /><small>{label}</small></div></div>
              </div>
            ))}
          </div>
          <div className="lp-orbit-core"><span>NEAR</span><small>NEAR Intents</small></div>
        </div>
        <div className="lp-intents-copy lp-reveal" style={idx(1)}>
          <Badge>Powered by NEAR Intents</Badge>
          <h2>You choose the outcome. Solvers find the route.</h2>
          <p>NEAR Intents flips cross-chain transfers around. Instead of plotting a path through bridges and exchanges, you sign the result you want and a network of solvers competes to deliver it.</p>
          <ol>
            {INTENT_STEPS.map((s, k) => (
              <li key={s.title}><span className="lp-card-ico"><Icon name={s.icon} size={16} /></span><em>0{k + 1}</em><h3>{s.title}</h3><p>{s.body}</p></li>
            ))}
          </ol>
          <a className="lp-link" href="https://docs.near-intents.org/" target="_blank" rel="noreferrer noopener">Learn more about NEAR Intents<Icon name="arrowUpRight" size={16} /></a>
        </div>
      </section>

      <section className="lp-section" id="networks">
        <SectionHead badge="Coverage" title={stats ? `${stats.networks} networks. ${stats.tokens} tokens. One app.` : 'Every network. Every token. One app.'} lead="From Bitcoin and Ethereum to Solana, TRON and TON, SpendX connects the chains people actually use through one simple flow." />
        <ul className="lp-tiles">
          {tiles === null
            ? Array.from({ length: 12 }, (_, k) => <li key={k}><Skeleton w="110px" h="24px" /></li>)
            : tiles.map((c, k) => <li key={c.blockchain} className="lp-reveal" style={idx(k % 6)}><ChainIcon chain={c.blockchain} small />{chainLabel(c.blockchain)}</li>)}
          {tiles && moreNetworks > 0 && <li className="lp-tile-more lp-reveal"><Icon name="plus" size={16} />{moreNetworks} more networks</li>}
        </ul>
        <div className="lp-popular lp-reveal">
          <div><h3>Popular tokens</h3><p>Stablecoins, blue chips and the native coins of every supported network, ready to swap, send or receive.</p></div>
          <ul>
            {popular.map(([s, c]) => <li key={s}><TokenIcon symbol={s} chain={c} small />{s}</li>)}
            {stats && moreTokens > 0 && <li className="lp-tile-more">+{moreTokens} more</li>}
          </ul>
        </div>
      </section>

      <section className="lp-section lp-faq" id="faq">
        <div className="lp-faq-left lp-reveal">
          <Badge>FAQ</Badge>
          <h2>Questions, answered.</h2>
          <div className="lp-faq-cta">
            <h3>Ready to see what you can spend?</h3>
            <p>Connect your wallet and get a spendability score for every asset in it.</p>
            <a className="lp-primary" href="#/portfolio">Check my portfolio</a>
          </div>
        </div>
        <div className="lp-faq-list lp-reveal" style={idx(1)}>
          {FAQ.map((f, k) => (
            <div key={f.q} className={k === open ? 'lp-faq-item open' : 'lp-faq-item'}>
              <button aria-expanded={k === open} aria-controls={`faq-${k}`} onClick={() => setOpen(k === open ? -1 : k)}>
                <span>{f.q}</span><i aria-hidden="true" />
              </button>
              <div className="lp-faq-body" id={`faq-${k}`} role="region"><p>{f.a.replace('{networks}', n).replace('{tokens}', t)}</p></div>
            </div>
          ))}
        </div>
      </section>

      <section className="lp-final lp-reveal">
        <div className="lp-final-glow" aria-hidden="true" />
        <span className="lp-final-mark"><LogoMark scale={1.1} /></span>
        <h2>Know what you can spend. <span className="lp-accent">Find smarter ways to pay.</span></h2>
        <p>Score your wallet, share one invoice, and let NEAR Intents handle the route across {n} networks and {t} tokens.</p>
        <div className="lp-actions">
          <a className="lp-primary" href="#/portfolio">Check what I can spend</a>
          <a className="lp-secondary" href="#/invoices">Try Smart Checkout</a>
        </div>
      </section>
    </>
  );
}
