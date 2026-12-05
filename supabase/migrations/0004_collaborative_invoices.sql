-- Collaborative Smart Checkout. Run in the Supabase SQL editor (or `supabase db push`) AFTER 0001-0003.
-- Same security model as before: Row Level Security on, NO policies, so only the backend (service-role key) can touch these tables.
--
-- How it fits together: an invoice is a USD target. Every contribution is its own ordinary payment_requests row (an exact-output
-- NEAR Intents payment sent straight to the merchant), linked here. Whether a contribution is confirmed is read from its
-- payment_attempts row by the backend; nothing a browser sends can mark money as received.
-- Nothing existing is altered.

create table if not exists invoices (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,                        -- unguessable id used in the shareable link
  merchant_address text not null,
  merchant_family text not null,
  title text not null check (char_length(title) between 1 and 140),
  description text check (description is null or char_length(description) <= 500),
  currency text not null default 'USD' check (currency = 'USD'),
  total_usd_cents bigint not null check (total_usd_cents > 0 and total_usd_cents <= 100000000),  -- integer cents: no float money
  dest_asset_id text not null,                      -- settlement asset: 1Click assetId, never a symbol
  dest_blockchain text not null,
  dest_symbol text not null,
  dest_decimals int not null check (dest_decimals >= 0),
  recipient text not null,
  allow_group boolean not null default true,        -- false = one payer must cover the whole invoice
  expires_at timestamptz,
  -- 'expired' and 'partially_funded' are derived from expires_at and the confirmed contributions, never stored.
  status text not null default 'open' check (status in ('open', 'completed', 'cancelled')),
  completed_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists invoice_contributions (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references invoices(id) on delete restrict,
  request_id uuid not null unique references payment_requests(id) on delete restrict,  -- one contribution per payment request: no double counting
  contributor_address text not null,
  contributor_family text not null,
  amount_usd_cents bigint not null check (amount_usd_cents > 0),
  dest_amount_base_units text not null check (dest_amount_base_units ~ '^[1-9][0-9]*$'),  -- what the merchant receives, in settlement-token base units
  price_usd numeric not null check (price_usd > 0),      -- settlement token price used for the USD valuation
  price_source text not null check (price_source in ('coingecko', 'oneclick-catalog')),
  price_at timestamptz not null,                        -- when that price was observed
  -- true while this contribution counts against the invoice (reserved, in flight, or confirmed). The backend turns it off when
  -- a contribution fails, is refunded, is cancelled or expires, which frees that share for someone else.
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create index if not exists invoice_contributions_invoice_idx on invoice_contributions (invoice_id, created_at);
create index if not exists invoices_merchant_idx on invoices (merchant_address, created_at desc);

-- Over-funding guard, enforced by the database itself so two contributors racing for the last dollars cannot both win.
create or replace function invoice_capacity_guard() returns trigger language plpgsql as $$
declare total bigint; used bigint;
begin
  if not new.active then return new; end if;
  select total_usd_cents into total from invoices where id = new.invoice_id for update;  -- serialises contributions per invoice
  select coalesce(sum(amount_usd_cents), 0) into used from invoice_contributions
    where invoice_id = new.invoice_id and active and id <> new.id;
  if used + new.amount_usd_cents > total then
    raise exception 'invoice_over_capacity' using errcode = 'P0001';
  end if;
  return new;
end $$;
drop trigger if exists invoice_capacity_guard_trg on invoice_contributions;
create trigger invoice_capacity_guard_trg before insert or update of active, amount_usd_cents on invoice_contributions
  for each row execute function invoice_capacity_guard();

create table if not exists incentive_campaigns (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references invoices(id) on delete restrict,
  kind text not null check (kind in ('percent_discount', 'fixed_cashback')),
  reward_bps int check (reward_bps is null or (reward_bps > 0 and reward_bps <= 5000)),   -- percent_discount: 0.01% to 50%
  reward_usd_cents bigint check (reward_usd_cents is null or reward_usd_cents > 0),       -- fixed_cashback
  eligible_asset_id text,                              -- the contributor's SOURCE token (null = any)
  eligible_blockchain text,                            -- the contributor's source network (null = any)
  min_contribution_usd_cents bigint not null default 0 check (min_contribution_usd_cents >= 0),
  max_budget_usd_cents bigint not null check (max_budget_usd_cents > 0),
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  check ((kind = 'percent_discount' and reward_bps is not null and reward_usd_cents is null)
      or (kind = 'fixed_cashback' and reward_usd_cents is not null and reward_bps is null))
);
create index if not exists incentive_campaigns_invoice_idx on incentive_campaigns (invoice_id);

-- A reward is a recorded OBLIGATION of the merchant, created only after the contribution is confirmed and eligibility is
-- checked against the verified payment. SpendX does not hold or send rewards: 'paid' only appears when the merchant records a transfer.
create table if not exists reward_records (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references incentive_campaigns(id) on delete restrict,
  contribution_id uuid not null unique references invoice_contributions(id) on delete restrict,  -- one reward per contribution
  invoice_id uuid not null references invoices(id) on delete restrict,
  recipient_address text not null,
  amount_usd_cents bigint not null check (amount_usd_cents > 0),
  source_asset_id text not null,                       -- what eligibility was checked against
  source_blockchain text not null,
  status text not null default 'pending' check (status in ('pending', 'paid', 'void')),
  paid_tx_hash text,                                   -- recorded by the merchant, not verified by SpendX
  created_at timestamptz not null default now(),
  settled_at timestamptz
);
create index if not exists reward_records_campaign_idx on reward_records (campaign_id);

-- One row when an invoice is completed: the confirmed total that was actually delivered to the merchant.
create table if not exists invoice_settlements (
  invoice_id uuid primary key references invoices(id) on delete restrict,
  settled_usd_cents bigint not null check (settled_usd_cents > 0),
  contribution_count int not null check (contribution_count > 0),
  completed_at timestamptz not null default now()
);

alter table invoices enable row level security;
alter table invoice_contributions enable row level security;
alter table incentive_campaigns enable row level security;
alter table reward_records enable row level security;
alter table invoice_settlements enable row level security;
