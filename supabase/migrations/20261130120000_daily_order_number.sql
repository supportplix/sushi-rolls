-- Daily invoice numbers.
--
-- Receipts must restart at #1 every business day while orders.order_number
-- stays globally unique (reports, backup/restore and split_order depend on
-- that). So every order gains a second, human-facing number:
--
--   business_date → the calendar day of created_at in Africa/Cairo (midnight)
--   daily_number  → 1, 2, 3, ... inside that day
--
-- A BEFORE INSERT trigger assigns both, so every insert path (submit_order,
-- split_order, backup restore, manual SQL) is numbered without touching the
-- RPCs. A per-day advisory lock keeps two concurrent inserts from picking the
-- same number; the unique index below is the final guard.

alter table public.orders add column if not exists business_date date;
alter table public.orders add column if not exists daily_number bigint;

-- Backfill history: each existing order keeps its chronological position in
-- its own day, so old receipts stay stable instead of renumbering randomly.
update public.orders
set business_date = (created_at at time zone 'Africa/Cairo')::date
where business_date is null;

with numbered as (
  select id,
         row_number() over (
           partition by business_date
           order by created_at, order_number
         ) as rn
  from public.orders
  where daily_number is null
)
update public.orders o
set daily_number = n.rn
from numbered n
where o.id = n.id;

-- security definer: the trigger must see every row of the day to pick the next
-- number, even when the insert runs under RLS as an ordinary staff user.
create or replace function public.assign_order_daily_number()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.business_date is null then
    new.business_date := (coalesce(new.created_at, now()) at time zone 'Africa/Cairo')::date;
  end if;
  if new.daily_number is null then
    perform pg_advisory_xact_lock(hashtext('orders_daily_number:' || new.business_date::text));
    select coalesce(max(daily_number), 0) + 1
      into new.daily_number
    from public.orders
    where business_date = new.business_date;
  end if;
  return new;
end;
$$;

drop trigger if exists orders_assign_daily_number on public.orders;
create trigger orders_assign_daily_number
  before insert on public.orders
  for each row execute function public.assign_order_daily_number();

alter table public.orders alter column business_date set not null;
alter table public.orders alter column daily_number set not null;

create unique index if not exists orders_business_date_daily_number_key
  on public.orders (business_date, daily_number);

create index if not exists orders_business_date_created_idx
  on public.orders (business_date, created_at);
