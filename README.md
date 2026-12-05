# SpendX

**Pay on any chain with any token.** SpendX is a cross-chain payment and swap layer built on **NEAR Intents**.
A merchant asks for an exact amount of a token on a chain of their choice. A customer pays from whatever token
and chain they already hold. NEAR Intents routes and settles the transfer, and SpendX tracks it to delivery and,
where it can, checks that delivery on the destination chain itself.

> **Status: hackathon build (NEAR HACKATHON 2026).** This README describes what the code does today.
> Rows marked *not yet implemented* or *not yet tested with real funds* are exactly that.

---

## Contents

1. [What SpendX is](#what-spendx-is)
2. [The problem](#the-problem)
3. [How a payment works](#how-a-payment-works)
4. [Architecture](#architecture)
5. [NEAR technologies used, and how](#near-technologies-used-and-how)
6. [Safety design](#safety-design)
7. [What works today](#what-works-today)
8. [Run it locally](#run-it-locally)
9. [Configuration](#configuration)
10. [Revenue](#revenue)
11. [Deploying (Render and Vercel)](#deploying-render-and-vercel)
12. [Testing instructions](#testing-instructions)
13. [Project layout](#project-layout)
14. [Hackathon disclosure](#hackathon-disclosure)

---

## What SpendX is

SpendX has three connected parts:

- **Payment requests (merchant side).** A merchant signs in with a wallet and creates a request: *"I want exactly 25 USDC on Base, sent to this address."*
  They get a shareable link (`/#/pay/<slug>`) and a dashboard that shows each request's status.
- **Pay with anything (customer side).** The customer opens the link, connects a wallet, and picks any source network and token from the live NEAR Intents catalog.
  SpendX gets a quote that delivers the **exact** amount the merchant asked for, shows the cost, and asks the customer to approve one transfer from their own wallet.
- **One-click Swap.** The same machinery for personal use: send an exact amount of one token, receive another token on any chain, delivered to your own address.
  An optional **AI assistant** turns a sentence such as "10 SOL to USDC on Base" into a pre-filled swap card for review. It only proposes; it can never sign or send.

SpendX never holds keys and never holds funds. Every transfer is signed by the customer in their own wallet,
and the money moves through NEAR Intents' deposit addresses, not through a SpendX account.

## The problem

Getting paid on a specific chain, in a specific token, normally forces the payer to do the work:
swap into the right token, bridge to the right chain, maybe swap again, then send, with a different wallet, fee and failure mode at each step.
Merchants either accept only what is convenient for them (and lose customers) or reconcile a mess of partial and misrouted payments.

SpendX collapses that into one step for the customer and one guarantee for the merchant:

- The **customer** chooses what they hold and approves a single transfer.
- The **merchant** receives *exactly* the requested amount, in the requested token, on the requested chain.
- If the cross-chain swap fails, NEAR Intents **refunds the customer** to their own address, and SpendX shows the refund.
- A payment is only shown as **confirmed after delivery is confirmed**, not when the customer clicks send.

## How a payment works

1. **Request.** The merchant creates a request: amount, destination token and chain, recipient address. It is stored with a unique link.
2. **Choose.** The customer opens the link and picks a source token and chain from the live catalog. Whether a pair is routable is decided by a live quote, never assumed.
3. **Preview.** SpendX asks 1Click for a **dry** quote (`dry: true`, `swapType: EXACT_OUTPUT`, `depositType: ORIGIN_CHAIN`). A dry quote can never create a deposit address, so previews are free and safe.
4. **Final quote.** When the customer continues, SpendX requests a **live** quote and checks it before showing anything (see [Safety design](#safety-design)).
5. **Pay.** The customer approves one transfer from their own wallet to the quote's deposit address.
6. **Track.** SpendX polls the 1Click status API and, for supported destination chains, reads the destination chain directly to confirm the recipient received at least the promised amount.
7. **Settle or refund.** On success the request shows **Verified on-chain** (or **Delivery reported by NEAR Intents** where SpendX cannot check the chain). On failure the refund is shown.

Nothing is hardcoded to specific chains or tokens. Selectors are built from the 1Click token catalog.

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser (React + Vite)"]
    UI["Swap / Pay / Merchant / Activity"]
    W["Wallet adapters<br/>EVM · Solana (any wallet) · NEAR Connect"]
  end

  subgraph Server["SpendX server (Node + Express)"]
    API["REST API"]
    SVC["Payment service<br/>requests · attempts · state machine"]
    VER["Delivery verifiers<br/>EVM · Solana"]
    REC["Reconciler<br/>(every 20 s)"]
    PROXY["/api/solana-rpc<br/>(read-only proxy)"]
    AST["AI assistant<br/>(proposes only)"]
  end

  DB[("Supabase<br/>Postgres")]
  OC["NEAR Intents<br/>1Click API"]
  RPC["Chain RPCs<br/>(EVM · Solana)"]
  NRPC["NEAR RPC"]
  LLM["Language model<br/>(optional)"]

  UI -->|"/api"| API
  W -->|"user signs and sends"| RPC
  W -->|"NEP-141 / NEP-145 reads"| NRPC
  W -->|"Solana reads"| PROXY
  API --> SVC
  SVC --> OC
  SVC --> DB
  SVC --> VER
  VER --> RPC
  PROXY --> RPC
  REC --> SVC
  AST --> LLM
  API --> AST
```

### How the pieces fit

| Layer | Where | Responsibility |
| --- | --- | --- |
| **Web app** | `web/` | React single-page app. Hash routes (`#/swap`, `#/pay/<slug>`, `#/payments`, `#/activity`, `#/merchant`), live catalog selectors, quote previews, wallet connection, review and status screens. Reads balances from the customer's own wallet in the browser. |
| **Wallet adapters** | `web/src/wallets/` | One adapter per wallet family behind a common interface (connect, balance, sign message, send deposit). EVM (EIP-6963), Solana (Wallet Standard: Phantom, Solflare, OKX, Backpack and others), NEAR (NEAR Connect). |
| **Server** | `server/` | Express API, payment service, 1Click client, quote validation, delivery verifiers, reconciler, auth, assistant, security headers. |
| **Shared logic** | `shared/` | Pure, testable code used by both sides: address validation, base-unit amounts, the payment state machine, quote validation, deposit classification, NEAR and SPL transaction planning. |
| **Storage** | `supabase/` | Postgres tables `payment_requests` and `payment_attempts`, row level security on, and a unique index that allows only **one live attempt per request**. `REPOSITORY=memory` exists for local development only. |

### Trust boundaries

- **The browser holds no secrets.** It talks to SpendX's own `/api`. Solana reads go through `/api/solana-rpc`, so a private RPC key lives only on the server.
- **The server never holds user keys.** It builds quotes and records state. It cannot move a user's funds.
- **The wallet is the only signer.** Every deposit and every sign-in message is approved by the user in their own wallet.
- **Delivery is confirmed, not assumed.** The payment state machine refuses to show "paid" until delivery is confirmed or honestly labelled as only *reported*.

### Payment state machine

`awaiting_payment → payment_initiated → source_submitted → processing → destination_confirmed`, with the side exits
`incomplete_deposit`, `refunded`, `failed`, `expired`, `cancelled` and `needs_review`.
A 1Click `SUCCESS` is held in `processing` until delivery is verified; if the destination check disagrees (wrong recipient, too little, wrong asset),
the payment becomes `needs_review` and is never shown as paid.

## NEAR technologies used, and how

### 1. NEAR Intents, 1Click Swap API

Base URL `https://1click.chaindefuser.com`. Implemented in `server/src/oneclick.ts` (backend only; the optional partner key goes in the `X-API-Key` header).

| Endpoint | What SpendX uses it for |
| --- | --- |
| `GET /v0/tokens` | Builds the **live catalog**: every network and token in the selectors, price hints, and the decimals used for exact amounts. Look-alike tokens are flagged. |
| `POST /v0/quote` | **Dry quotes** for previews (no deposit address). **Live quotes** for the final step, which return the deposit address and deadline. Payments use `EXACT_OUTPUT` (the merchant gets exactly the amount). Swaps use `EXACT_INPUT` with a guaranteed minimum and slippage between 0.1% and 5%. |
| `POST /v0/deposit/submit` | Tells 1Click the source transaction hash right after the customer sends, as an optional speed-up. 1Click also detects deposits by itself. |
| `GET /v0/status` | Polled to follow the transfer: `PENDING_DEPOSIT`, `KNOWN_DEPOSIT_TX`, `PROCESSING`, `SUCCESS`, `INCOMPLETE_DEPOSIT`, `REFUNDED`, `FAILED`. Mapped to SpendX's payment states. |

Request settings used: `depositType: ORIGIN_CHAIN`, `recipientType: DESTINATION_CHAIN`, `refundType: ORIGIN_CHAIN`, with the payer's address as the refund address.

### 2. Quote signature verification (1Click SDK)

`@defuse-protocol/one-click-sdk-typescript` provides `verifyQuoteSignature`. SpendX runs it on every live quote, on the untouched API response, and refuses unsigned or invalid quotes.

### 3. Live-quote validation (`shared/src/quote-validation.ts`)

Before a deposit address is ever shown, SpendX checks the live quote against the request: swap and deposit types, source and destination asset, recipient, refund address,
exact requested amount, that the quote delivers **at least** the requested amount, that the deposit address and deadline exist, and that the deadline leaves a safe margin. Any mismatch blocks the payment with the reason.

### 4. NEAR Connect and NEP-141 / NEP-145 (paying from a NEAR account)

- **Wallet connection:** `@hot-labs/near-connect` (`web/src/wallets/WalletContext.tsx`), loaded lazily. Users pick HOT, Meteor, Nightly and other NEAR wallets in NEAR Connect's own selector.
- **Token transfer:** NEP-141 `ft_transfer` with exactly 1 yoctoNEAR attached, signed through the wallet's `signAndSendTransaction`.
- **Storage registration:** NEP-145. SpendX reads `storage_balance_of` for the deposit address and, if it is not registered, adds a `storage_deposit` action using `storage_balance_bounds().min` in the same approval (`shared/src/near-deposit.ts`, `web/src/wallets/near.ts`).
- **Reads:** balances and registration status come from NEAR JSON-RPC (default `https://free.rpc.fastnear.com`, override with `VITE_NEAR_RPC_URL`).

### 5. NEAR as a destination

Merchants and swappers can receive on NEAR. Delivery on NEAR cannot be checked independently by SpendX yet, so it is labelled **Delivery reported by NEAR Intents**, with the destination transaction link, never "verified".

### 6. NEAR Intents Explorer and docs

The landing page and status screens link to <https://explorer.near-intents.org> and <https://docs.near-intents.org/>. All numbers on the landing page (network and token counts, the hero quote) come from the live API.

## Safety design

- **Exact amounts, in integers.** Amounts are base-unit integers end to end; there is no floating-point money.
- **Signed and validated quotes.** Signature check plus field-by-field validation of every live quote.
- **One live attempt per request.** A unique database index makes it impossible to open two live payments for one request. If a deposit lands after the deadline, the original attempt is revived instead of opening a second one, so a merchant is never paid twice.
- **No false "paid".** A payment is confirmed only after delivery is verified (EVM, Solana) or honestly labelled as reported (other chains). A mismatch becomes **Needs review**.
- **Independent delivery checks.** The EVM verifier reads ERC-20 `Transfer` logs and native transfers. The Solana verifier reads SOL and SPL token balance changes. Both require the *recipient* to have received *at least* the promised amount, and anything not positively confirmed is never reported as verified.
- **Address checks.** EVM and Solana addresses are validated. For chains without a local validator, the user must explicitly confirm the address.
- **Wallet sign-in is text only.** Merchant sign-in signs a plain message (EVM EIP-191, Solana ed25519). Challenges are single-use and expire after 5 minutes; sessions last 12 hours.
- **The assistant cannot act.** The model only fills a fixed schema. Ordinary code matches tokens against the live catalog, validates amounts and addresses, and reports ambiguity. It has no wallet access, and balance questions are answered from the person's own wallet in the browser, so the model never sees holdings. An address taken from a message is flagged for the user to check.
- **No keys in the browser.** The build fails if `VITE_SOLANA_RPC_URL` looks like it contains a key. The `/api/solana-rpc` proxy allows only the five read calls the app uses, rejects batches, requires a mint filter on token lookups, and is rate limited per client.
- **Hardened server.** Security headers (frame blocking, `nosniff`, no referrer, HSTS in production, CSP in report-only mode until `CSP_ENFORCE=1`), request body limits, and a production check that refuses to start without `SESSION_SECRET`, `PUBLIC_ORIGIN` and a real database.

## What works today

Supported wallet families: **Solana, EVM and NEAR**. Merchants can request payment on **any chain in the live catalog**, since receiving needs only an address.

| Area | State |
| --- | --- |
| 1Click client, dynamic catalog, exact-output and exact-input quotes, live-quote validation, signature check | Implemented. Tokens and dry quotes verified against the live API |
| Payment service (requests, previews, attempts, deposits, status, refunds, expiry, duplicate protection, background reconciler) | Implemented, unit-tested |
| Merchant sign-in by wallet signature (EVM and Solana) | Implemented. Solana tested with real keys; EVM exercised with a real wallet |
| Merchant sign-in with a NEAR wallet (NEP-413) | *Not yet implemented* (sign in with EVM or Solana; you can still receive on NEAR) |
| REST API and Express server | Implemented and deployed (Render API, Vercel site) |
| Web app: landing page, swap workspace, payment screen, wallet modal, review modal, activity, merchant dashboard, live status tracker | Implemented and running in the browser |
| Solana balance and token reads through the server proxy | Implemented and confirmed working in the deployed setup |
| One-click **Swap** (exact input, delivered to your own address) | Implemented end to end and exercised with real funds |
| Paying from **EVM wallets**: native and ERC-20 on Ethereum, Base, Arbitrum, Optimism, Polygon, BNB Chain, Avalanche, Gnosis, Scroll | Implemented and tested with real funds |
| Paying from six more EVM chains: Berachain, X Layer, Monad, ADI Chain, Plasma, Aurora (the wallet is asked to add the network if it does not have it) | Implemented 2026-11-24; chain ids checked against each chain's docs; not yet tested with real funds or a live catalog |
| Paying from **Phantom (Solana)**: native SOL and classic SPL tokens (creates the recipient's token account when missing) | Implemented and tested with real funds. Token-2022 mints are refused on purpose (they can carry transfer fees or hooks) |
| Paying from a **NEAR wallet**: NEP-141 tokens, including one-time storage registration | Implemented; adapter logic unit-tested against a fake NEAR RPC and run with a real wallet or funds |
| Independent delivery verification on **EVM and Solana** destinations | Implemented; tested against simulated chain responses (correct, wrong recipient, too little, reverted, not yet visible) and run against live chains |
| Delivery verification for **NEAR** and other destinations | *Not available*: shown as "reported by NEAR Intents" with the transaction link |
| AI assistant (swap sentence to a pre-filled card; balance questions; pasted payment links open directly) | Implemented, unit-tested with simulated replies. Works with Anthropic or any OpenAI-compatible endpoint, with an optional fallback model. Hidden unless a key is set |
| Supabase storage | Required in production (the server refuses `REPOSITORY=memory`). Check a connection with `npm run db:check` |
| Real mainnet payments end to end | Tx Hashs: 5Ni32Q9eHCsBuYgjaKsbs7WLmktg7NECMDegcFJKbsxArNKfdkH9TQPvAtBv3AoVWrrKeena7HADNjXVN6LDqjdJ, 4e6vU6BPBQ1G2Sy85xtJPcDhUAbydYUrKGGqC52EkAxmkSH1QosGZqEwzZRu2D5rwdwNnVwKQHdMZUiU81uDaM6r |

150+ unit tests cover the shared logic, server, and wallet adapters (`npm test`, no network needed).

## Run it locally

Requires **Node.js 22.18 or newer**.

```bash
npm install
cp .env.example .env        # then edit .env (see Configuration)
npm test                    # unit tests, no network needed
```

Two terminals:

```bash
npm start      # API on http://localhost:8787
npm run dev    # web app on http://localhost:5173 (proxies /api to the API)
```

The landing page is the home page (`http://localhost:5173/`); **Launch app** opens the swap at `#/swap`.
For a single-server build, run `npm run build` and then `npm start`; the API serves `web/dist`.

Useful scripts: `npm run typecheck`, `npm run db:check`, `npm run ai:check`, and `npm run discover` to explore the live catalog:

```bash
npm run discover                              # list the live catalog
npm run discover -- --find USDC               # find an asset
npm run discover -- --chain sol               # assets on one chain
npm run discover -- --pair "sol:SOL>base:USDC" --amount 1 --addr "svm=<solana address>,evm=<0x address>"   # dry quote only
```

`discover` only requests **dry** quotes, which can never create a deposit address or move funds.

## Configuration

Copy `.env.example` to `.env`. **Never commit `.env`**, and never put a secret in a `VITE_` variable: those are bundled into public JavaScript.

### Email alerts

Merchants can get an email when a payment link is **paid, fails or is refunded**. It is optional and off until `EMAIL_API_KEY` and `EMAIL_FROM` are set.

1. Run `supabase/migrations/0003_alerts.sql` in the Supabase SQL editor.
2. Pick a provider. **Brevo** (free, about 300 emails a day) lets you send from a single verified address, no domain needed: create an account, add and verify your sender address under *Senders*, then create an API key under *SMTP & API*. **Resend** is the alternative, but its free plan only sends to people other than yourself once you own and verify a domain.
3. On the server set `EMAIL_PROVIDER`, `EMAIL_API_KEY`, `EMAIL_FROM` (and optionally `EMAIL_FROM_NAME`). Without them the Merchant tab simply shows no alerts card.

How it behaves: a merchant adds an email on the Merchant tab and confirms it with a 6-digit code, so nothing is ever sent to an address that has not been confirmed. When a payment link reaches a final state SpendX saves a job in the database and the background job sends it, retrying failures for hours, so a restart or a sleeping free-plan server delays an alert but never loses it. Emails hold the amount, the token and chain, the merchant's own note and a link to the dashboard; they never contain deposit addresses or the secret attempt id. The merchant's email is personal data: **Turn off** in the Merchant tab deletes it.

### Server

| Variable | Required | Purpose |
| --- | --- | --- |
| `SESSION_SECRET` | Yes | At least 32 random characters. Signs sign-in challenges and sessions. |
| `PUBLIC_ORIGIN` | In production | The https address people open SpendX at (no path, no trailing slash). Written into the wallet sign-in message. |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | In production | Database. Run the files in `supabase/migrations/` in order (`0001`, `0002`, `0003`). The service-role key is server only. |
| `REPOSITORY` | No | `memory` for local development only (data resets on restart). Default is Supabase. |
| `SOLANA_RPC_URL` | No | Solana RPC for delivery checks **and** the `/api/solana-rpc` proxy the browser uses. A keyed URL (for example Helius) belongs here, never in a `VITE_` variable. |
| `RPC_URL_<CHAIN>` | No | Per-chain RPC for delivery checks, for example `RPC_URL_BASE`. EVM chains default to viem's public RPC. |
| `ONECLICK_API_KEY` | No | Free from <https://partners.near-intents.org>. It changes how 1Click's cut and your fee are split, see [Revenue](#revenue). |
| `FEE_RECIPIENT` | To earn | The NEAR Intents account that receives SpendX's fee (for example `yourname.near`). Nothing is charged until this and a fee below are set. |
| `SWAP_FEE_BPS`, `PAYMENT_FEE_BPS` | To earn | What SpendX wants to **keep** on a swap and on a merchant payment, in basis points (25 = 0.25%). Default 0. |
| `FEE_REFERRAL` | No | Partner tag sent to 1Click so volume is attributed to you (lowercase, default `spendx` once fees are on). |
| `COINGECKO_API_KEY` | No | Free demo key from CoinGecko. Chain and token logos are fetched from CoinGecko by the server and cached for 12 hours; without a key the public rate limit applies. Anything CoinGecko lacks falls back to the PNGs in `web/public/icons`, then a letter disc. |
| `ONECLICK_BASE_URL` | No | Override the 1Click API base URL. |
| `EMAIL_API_KEY`, `EMAIL_FROM` | For alerts | Turns on merchant email alerts (both are needed). `EMAIL_FROM` is the address alerts are sent from. See [Email alerts](#email-alerts). |
| `EMAIL_PROVIDER` | No | `brevo` (default) or `resend`. |
| `EMAIL_FROM_NAME` | No | Sender name shown in the inbox. Default `SpendX`. |
| `TRUST_PROXY` | Behind a proxy | Number of proxy hops to trust so rate limits see the real client IP (`1` for Render alone, `2` for Vercel in front of Render). |
| `SLIPPAGE_BPS` | No | Default swap slippage in basis points (default 100 = 1%). |
| `QUOTE_DEADLINE_MINUTES` | No | Quote validity window (default 10, range 3 to 60). |
| `LINK_EXPIRY_MINUTES` | No | How long a merchant payment link stays usable after it is created (default 30, range 1 to 10080). |
| `RECONCILE_INTERVAL_SECONDS` | No | Background status refresh (default 20; `0` turns it off; minimum 5). |
| `CSP_ENFORCE` | No | Set to `1` to enforce the Content-Security-Policy once the browser console shows no reports. |
| `PORT` | No | Defaults to 8787 locally; hosts such as Render set it for you. |

### Assistant (optional, server side only)

| Variable | Purpose |
| --- | --- |
| `AI_PROVIDER` | `anthropic` or `openai`. If unset, whichever key is present is used (Anthropic first). |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | Anthropic provider. Check the model name against Anthropic's docs. |
| `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL`, `OPENAI_REASONING_EFFORT` | Any OpenAI-compatible endpoint. |
| `AI_FALLBACK_PROVIDER`, `AI_FALLBACK_API_KEY`, `AI_FALLBACK_BASE_URL`, `AI_FALLBACK_MODEL`, `AI_FALLBACK_REASONING_EFFORT` | Optional second model used if the first fails. |
| `AI_TIMEOUT_MS` | Per-request timeout. |

With no key set, the assistant is simply hidden.

### Web build (public, never secrets)

| Variable | Purpose |
| --- | --- |
| `VITE_SOLANA_RPC_URL` | Optional **key-free** Solana endpoint for the browser. Leave it unset to use the built-in `/api/solana-rpc` proxy. The build fails if the value looks like it contains a key. |
| `VITE_NEAR_RPC_URL` | Optional NEAR RPC override (default `https://free.rpc.fastnear.com`). |

## Revenue

SpendX earns through 1Click's `appFees` quote parameter. It is an interface fee, the same model Uniswap's web app, Jupiter and OKX's DEX API offer integrators. It is **off until you set `FEE_RECIPIENT` and a fee**, and it is taken from the token the customer sends:

- **Payments** (exact output): the fee raises what the payer sends. The merchant still receives exactly the amount on the link.
- **Swaps** (exact input): the fee comes out of the amount the customer entered. The guaranteed minimum is unaffected.
- The preview shows it as its own **Includes SpendX fee** line (it is already part of the estimated cost), and the signed quote must echo the fee back unchanged or it is rejected.

**How 1Click splits it** (NEAR Intents, Fee Configuration docs). The rules are encoded in `shared/src/fees.ts`:

| | You set `X` bps to keep | Customer pays in total |
| --- | --- | --- |
| **With** `ONECLICK_API_KEY` | SpendX submits `2X`; 1Click takes the other half, minimum 20 bps (1 bp for stablecoin pairs) | about `X + max(X, 20)` |
| **Without** a key | The docs say SpendX keeps the whole fee. **Measured live: the fee is split here too**, so SpendX submits `2X` (see below) | about `2X + 25` |

The combined total may not exceed 500 bps, so config refuses settings above that. A startup warning prints what each setting means for the customer. Better terms than the default 50/50 split are negotiated through the Partner Portal.

**Verify before going live.** These rules are published, not something the code can prove offline. `npm run fee:check` sends dry quotes only (no funds can move) and compares a quote with your fee against one without:

```bash
FEE_RECIPIENT=yourname.near ONECLICK_API_KEY=... npm run fee:check -- \
  --pair "base:USDC>arb:USDC" --amount 100 --addr "evm=0x<any evm address>" --keep 25 --no-key-too
# add --input to measure a swap instead of a payment
```

It prints what 1Click echoed back, the measured extra cost in basis points, and whether that matches the published rules. If it says it does not, do not trust the numbers in this section for that route.

**Measured against the live API (keyless, dry quotes, 2026-11-22):** the customer pays the full submitted fee extra, but 1Click lists our entry as half of it, rounded up: 25 to 13, 50 to 25 and 11 to 6 on payments, and 25 to 13 on swaps. The code therefore assumes the 50/50 split applies without an API key too (`ONECLICK_SPLITS_WITHOUT_KEY` in `shared/src/fees.ts`): to keep 25 bps it submits 50, and customers pay about 50 bps extra on top of 1Click's base fee. Confirmed with real money on 2026-11-22: a swap and a merchant payment each credited exactly the share 1Click reported (no API key for the swap; ETH on Base for the payment). The preview's "Includes SpendX fee" line shows that reported share. **Exception, measured on one route:** when the payer's token and the merchant's token are the identical asset on the same chain (ETH on Base to ETH on Base), 1Click does not split the fee: 50 submitted came back as 50 and 50 bps arrived. The code therefore submits only what you keep for those payments, so the payer pays about 25 bps for keep 25, not 50. Check another same-chain route with `npm run fee:check` before relying on this beyond identical assets (for example `--pair "base:USDC>base:ETH"`). Quote validation accepts a lower echoed fee for this reason, and still rejects a missing entry, a different recipient, a zero fee, or a higher fee than was requested.

**Seeing the money.** Fees are credited to `FEE_RECIPIENT`'s balance inside the NEAR Intents contract, in the token the customer sent (SOL for a SOL swap). That is not a normal wallet token, so wallets usually show nothing. Read it with `npm run fee:balance -- --account yourname.near --token nep141:sol.omft.near --decimals 9` (read-only; find asset ids with `npm run discover -- --find SOL`).

**Collecting the money.** Fees accrue in whatever token the customer sent. For volume across many tokens, 1Click can aggregate them into one asset and withdraw automatically (an `ANY_INPUT` quote whose `depositAddress` becomes your `FEE_RECIPIENT`; needs an API key). Each stored attempt keeps its signed quote including `appFees`, and the Explorer API reports fees per transaction, so revenue can be reconciled.

## Deploying (Render and Vercel)

SpendX can run as **one container** (the server serves the API and the built site), which is the simplest route. It also works split:
**Render** runs the API and **Vercel** serves the website, with Vercel forwarding `/api` to Render.

1. **Supabase:** run `supabase/migrations/0001_init.sql` in the SQL editor; note the project URL and service-role key.
2. **Render (API):** New Web Service, **Docker** runtime (the `Dockerfile` builds and runs everything), health check path `/api/health`, a **single instance**. Set the server variables above (`SESSION_SECRET`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `PUBLIC_ORIGIN`, `TRUST_PROXY`, and optionally `SOLANA_RPC_URL`, `ONECLICK_API_KEY` and the assistant keys).
3. **Vercel (site):** import the repo; the root `vercel.json` already sets install, build (`npm run build`) and output (`web/dist`), forwards `/api/*` to your Render service, and adds security headers. Set the destination in `vercel.json` to your Render URL. **No environment variables are needed on Vercel**; do not set `VITE_SOLANA_RPC_URL` with a key. Use Node 22.x.
4. **Finish:** set `PUBLIC_ORIGIN` on Render to the final website address (the Vercel URL or your custom domain) and redeploy.
5. **Check:** `https://<your-render-service>/api/health` returns `{"ok":true}`, and so does `https://<your-site>/api/health` through the rewrite.

Notes: Render's free tier sleeps when idle, which pauses the background reconciler that advances open payments, so use an always-on instance for real payments.
If `npm ci` fails on a lockfile mismatch, regenerate the lockfile with `npx npm@10 install` and commit it.

## Testing instructions

### No funds needed

1. **Connect a wallet.** Open the app, click **Connect wallet**, and pick any EVM wallet, any Solana wallet, or a NEAR wallet.
   *Expected:* a chip with the wallet name and a shortened address.
2. **Sign in as a merchant.** Open **Merchant**, click **Sign in with ...**, and sign the message.
   *Expected:* the wallet shows a plain-text message (no transaction, no fee), then "Signed in as ..." and the create form.
3. **Create a payment link.** Choose a network and token to receive (for example Base and USDC), enter `1`, paste a recipient address, and click **Create payment link**.
   *Expected:* a link with **Copy link** and **Open payment page**, and a new row in the Payments table with "No payment yet".
4. **Preview as a customer.** Open the payment page and choose a network and token to pay with.
   *Expected:* the amount you would pay, estimated fees and delivery time from a live dry quote. Unsupported tokens are greyed out with the reason.
5. **Try the Swap.** Open **Swap**, choose a source and a destination, and enter an amount.
   *Expected:* the **You receive** box fills from a live quote, with rate, guaranteed minimum, cost and time under the card. Changing slippage or amount refreshes it. A warning appears if spread and fees exceed about 3%.
6. **Try the assistant** (needs an AI key). Type `10 SOL to USDC on Base`.
   *Expected:* the card fills in and nothing is sent. Typing `swap some USDC to SOL` returns a question, not a guess. Pasting a SpendX payment link opens it directly.

### New EVM chains (Berachain, X Layer, Monad, ADI, Plasma, Aurora)

Their ids, RPCs and explorers live in shared/src/evm-chains.ts. A wrong chain id could send a payment on the wrong network, so check before the first real payment:

npm run chains:check asks each chain's own RPC for its id and compares it with the table. Read-only. Expected: OK for every line and No chain id mismatches. Any MISMATCH means do not pay on that chain. UNREACHABLE only means that public RPC did not answer from your machine.
npm run discover -- --find MON (and BERA, OKB, XPL, ADI) shows whether the live catalog lists each native coin with the symbol and 18 decimals in the table. If it does not, that coin stays blocked on purpose; USDC and other tokens still work.
Make one small real payment on each chain. The wallet may ask you to add the network first: approve it, then approve the transfer. Check the status page shows Verified on-chain.

Public RPCs are rate limited. Set RPC_URL_MONAD, RPC_URL_BERA and so on on the server for production. New chains carry no SpendX fee until you add them to FEE_ROUTES after a real test.

### Fee check (optional, no funds)

Only if you set `FEE_RECIPIENT`: run `npm run fee:check` as shown under [Revenue](#revenue).
*Expected:* `[ok: our entry is present unchanged]`, a measured extra cost close to the published rule, and `RESULT matches the published rules`.

### Real funds (mainnet, small amounts)

NEAR Intents has **no testnet**, so a real payment uses real tokens. Use about 1 USDC and a recipient address you control.
Not yet recorded end to end; this section will be updated with real transaction hashes.

7. Click **Continue to final quote**. *Expected:* a Final quote card with the exact amount, deposit address, your refund address and a countdown. Nothing is sent yet.
8. Click **Approve in wallet and pay ...** and approve. *Expected:* your wallet shows one transfer to the deposit address, then the status page opens.
9. Watch the status page. *Expected:* steps advance from "Source transaction submitted" to "Processing cross-chain transfer" to "Destination payment confirmed".

### Verify the destination transaction

On the status page, **Source transaction** and **Destination transaction** link to block explorers; open the destination link and confirm the recipient and amount.
The page states how delivery was confirmed:

- **Verified on-chain**: SpendX read the destination chain and saw the recipient receive at least the promised amount.
- **Delivery reported by NEAR Intents**: SpendX cannot check that chain (for example NEAR), so only NEAR Intents' report and the transaction link back it up.
- **Needs review**: a transaction exists but does not match the recipient or amount. It is never shown as paid.

## Project layout

```
shared/    pure logic: addresses, amounts, state machine, quote validation, deposit planning (NEAR, SPL)
server/    Express API, 1Click client, payment service, verifiers, reconciler, auth, assistant, Solana RPC proxy
web/       React + Vite app, wallet adapters (EVM, Solana, NEAR Connect)
supabase/  database migration
scripts/   discover, db-check, ai-check, assistant-check
Dockerfile one-container build; vercel.json for the split deployment
```

## Network and cost notes

NEAR Intents has no testnet. Real payments mean mainnet with small amounts and gas on the source chain. Dry quotes are free.
The app never signs or sends a transaction without an explicit approval in the user's own wallet.

## Hackathon disclosure

- Built during NEAR HACKATHON (2026-11-01 to 2026-11-14). No pre-hackathon code.
- UI/UX design: supplied by the team as a Figma Make export (a cross-chain transfer interface). Its layout, palette and typography are implemented in plain CSS and React; its placeholder content (mock routes, canned assistant replies and portfolio figures) was deliberately not used.
- Libraries: React, Vite, viem, @solana/web3.js, @hot-labs/near-connect, Express, @supabase/supabase-js, @defuse-protocol/one-click-sdk-typescript. Fonts: DM Sans and Manrope (Google Fonts).

## Portfolio Intelligence & the Spendability Index

The Portfolio page has two views: **Holdings** (as before) and **Intelligence**. Intelligence answers: *how practical is what I hold for spending through SpendX?* It keeps four things separate: what is in the wallet, what SpendX (NEAR Intents 1Click) lists, what has a working route right now, and how healthy the market is.

### What it does

- **Independent Solana discovery.** After a scan, a connected Solana wallet is asked for native SOL and every classic SPL token account (read-only through the existing RPC proxy: no signing, no wallet prompt). Accounts of one mint are added up, zero balances dropped. Tokens SpendX does not list appear under "Also in your wallet" on Holdings and in the Intelligence table, but never in a payment or swap selector (those still read only the 1Click catalog).
- **Not a complete inventory.** Token-2022 tokens are not scanned and the page says so. EVM and NEAR still use the catalog scan; the inventory model (`shared/src/wallet-inventory.ts`) is built so discovery can be added for them later.
- **Identity is network + contract/mint**, never a symbol. Support is matched by that key against the live catalog (`supported` / `unsupported` / `unknown` when the catalog failed to load).
- **Unlisted tokens are treated as untrusted.** Only CoinGecko-listed tokens get a logo; others are badged "Unverified", and an unlisted token's price is ignored below $25,000 of pool liquidity so a fake pool cannot inflate your total.
- **Route checks** use dry quotes (`PaymentService.previewSwap`): same-chain USDC (or USDT), plus USDC on Solana when a Solana wallet is connected. No funds move, nothing is stored, the payment flow is untouched. A quote is treated as expired after 2 minutes. An "amount too small" answer is *no verdict*, not "no route".
- The existing hero total and chart are unchanged. Tokens outside the catalog are shown separately and are not in that total. The chart is captioned as price movement of today's holdings (not past balances, no deposits/withdrawals). 24h and 7d only; 30-day is not implemented.

### Spendability Index (0-100)

All weights and thresholds live in `SPENDABILITY_CONFIG` (`shared/src/spendability.ts`).

| Component | Weight | How it is measured |
|---|---:|---|
| SpendX route | 35% | live quote works = 100; listed but quote failed = 0; not in catalog = 0; not checked / no verdict = not measured |
| Conversion efficiency | 10% | what the live quote loses to fees and slippage (1 - USD out / USD in): 0.5% or less = 100, 5% or more = 0. Needs a working quote |
| Market liquidity | 20% | on-chain pool reserves ÷ amount to spend, log scale: 10x = 0, 1000x = 100 |
| Price stability | 20% | daily volatility = stdev of hourly log returns over 7 days × √24: 0.1% = 100, 8% = 0 (needs 48+ points) |
| Trading activity | 15% | 24h volume, log scale: $50k = 0, $50M = 100; capped at 60 if volume is over 2x market cap |

A component that cannot be measured is **not measured** (never 0 or 100); the others are re-weighted, and the page shows the share of weights measured plus a confidence label (high ≥ 85%, medium ≥ 55%). Conversion cost only counts as missing when a route works. Every asset also gets a **market-only score**, so a great market never hides a missing route. `spendable` is true only with a working live quote. The **portfolio score** is the value-weighted score of spendable assets with at least 60% of weights measured; unsupported assets never count. The explanation sentence is generated from the measured components only.

### Endpoints

CoinGecko (key stays on the server, header only; documented in the Demo API reference, so a free key should work, but verify with yours):
- `GET /onchain/networks/{network}/tokens/multi/{addresses}`: price, 24h volume, pool reserves, name/symbol/icon (30 addresses per call)
- `GET /coins/markets?ids=…&sparkline=true`: 24h change, market volume/cap, 7 days of hourly prices

1Click: `POST /v0/quote` (dry), already used by the swap preview; the token catalog via `/api/catalog`.

New SpendX endpoints: `POST /api/intelligence/market`, `POST /api/intelligence/routes` (both rate-limited, validated). The market server spaces CoinGecko calls (~2.2 s), caches 5 min, backs off 60 s on a 429, and serves the last good copy marked stale on errors. No new environment variables and no database changes.

Attribution shown on the page: "Data by CoinGecko API".

## Collaborative Smart Checkout (group invoices)

Several people pay one merchant invoice with different tokens, wallets and networks. Merchant: the **Smart Checkout** tab inside **Merchant** (`#/invoices`), next to Payment links. Contributors open the shared link (`#/invoice/<id>`).

### How it works (and why it is safe)

- An invoice is a **USD target** (`total_usd_cents`, integer cents), settled in one catalog token to one address.
- Every contribution is its **own ordinary exact-output NEAR Intents payment**, created as a normal payment request and sent **straight to the merchant's address**. SpendX never holds funds and uses no new smart contract. Quoting, signing, status checks, refunds and the background reconciler are the existing payment engine, unchanged.
- A contribution counts **only when its destination transfer is confirmed** (`destination_confirmed`, not a verification mismatch). The state is derived on the server from the payment engine's attempt records; nothing a browser sends can mark money as received. Each contribution shows whether delivery was **verified** by SpendX on the destination chain or only **reported** by NEAR Intents.
- **No over-funding.** A database trigger (`invoice_capacity_guard`) locks the invoice row and rejects a contribution that would push active shares above the total, so two people racing for the last dollars cannot both win. Shares of failed, refunded, cancelled or expired contributions are released and can be taken by someone else. In the rare case a late deposit lands after its share was reused, the extra is shown as "overpaid" for the merchant to refund.
- **Completion.** An invoice becomes `completed` (with an `invoice_settlements` row) only when confirmed contributions reach the total, never on reserved or in-flight money. Expiry is derived: an expired invoice with confirmed payments is "partially funded" (those payments already reached the merchant; nothing is pending to refund), with none it is "expired". Cross-chain contributions are not atomic; each has its own status.
- **Valuation.** Each contribution records the settlement token's USD price, its source and its time. CoinGecko is used first; the 1Click catalog price is the fallback. If the two disagree by more than 10%, nothing is created. Token amounts round up so the merchant is never short. These are valuations, never execution quotes.
- **Universal Payment Solver.** On the checkout page, SpendX reads the contributor's connected wallets, keeps only tokens in the 1Click catalog with enough balance, asks NEAR Intents for a real **dry quote** for each, and ranks them by estimated cost. Unsupported assets are never shown as payment options. CoinGecko prices are shown beside each quote as a labelled estimate. The final quote is locked when the contributor continues, and they approve it in their own wallet.
- **Solana.** Solana wallets connect, show SOL and SPL balances, get quotes and sign through the existing adapter. Contributions reconcile by transaction signature and the NEAR Intents status, as for any SpendX payment.

### Incentives ("bounties")

Merchants can offer a **percentage back** or a **fixed cashback**, limited to a source token/network, a minimum contribution, a total budget and an expiry. Eligibility is shown before paying and is **re-checked on the server against the verified payment** (the source token actually used) once the contribution is confirmed; a contribution that began while an offer was live keeps it. Budgets are enforced and the best eligible offer wins.

Rewards are **recorded obligations of the merchant**, shown as "pending". SpendX does not hold or send rewards. A reward only shows "paid" after the merchant records a transfer hash, which SpendX does not verify. Nothing is advertised as guaranteed.

### Database migration

Run `supabase/migrations/0004_collaborative_invoices.sql` in the Supabase SQL editor (after 0001-0003). It adds `invoices`, `invoice_contributions`, `incentive_campaigns`, `reward_records` and `invoice_settlements` (RLS on, no policies: server only) and the capacity trigger. It alters no existing table.

### Endpoints

Merchant (signed in): `POST/GET /api/merchant/invoices`, `GET /api/merchant/invoices/:slug`, `POST .../campaigns`, `POST .../cancel`, `POST .../rewards/:id/paid`. Public: `GET /api/invoices/:slug`, `POST /api/invoices/:slug/routes`, `POST /api/invoices/:slug/contributions`. Contributions then use the existing `/api/requests/:slug/attempts` and `/api/attempts/:id/...`. Contribution requests are hidden from the merchant's plain payment-link list.

### How to test it

1. Run migration 0004 (or `REPOSITORY=memory` locally), start the server and web app, and connect a wallet.
2. **Merchant → Smart Checkout → New invoice** → sign in → create a $200 invoice (e.g. USDC on Base, your address), optionally with an incentive → copy the link.
3. Open the link in other browsers or wallets (Solana, EVM, NEAR). Enter a share → **Find my best way to pay** → pick a route → **Contribute** → approve in the wallet.
4. Watch funding progress: shares show "Waiting", then "Processing", then "Confirmed". Only confirmed money moves the bar. When confirmed contributions reach $200 the invoice shows "Paid in full".
5. As the merchant, open the invoice to see rewards owed, record a reward transfer, or cancel.
6. Automated: `npm test` (342 tests; invoice rules in `shared/test/invoice.test.ts`, the full flow, races, expiry and rewards in `server/test/invoices.test.ts`).

### Known limitations

- Reward transfers are outside the MVP: they are recorded and tracked, not sent.
- A contribution's share is held for its payment link's lifetime (30 minutes by default) unless it fails or is cancelled earlier.
- Contributors identify by wallet address only (no accounts). The invoice link is unguessable but public to anyone who has it.
- Routes are checked for the largest-enough balances in the connected wallets (up to 12 assets per search) and only catalog tokens are considered.
- Delivery on chains SpendX cannot verify itself is "reported by NEAR Intents".
