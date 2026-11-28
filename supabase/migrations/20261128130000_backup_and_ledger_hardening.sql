-- SUSHI ROLLS — backup / ledger hardening (2026-11-28).
-- Apply AFTER 20261128120000_cancel_refund_and_attendance_guard.sql.
--
-- MD-17  get_dashboard.profit_estimate used gross sales, report_profit uses
--        net sales (total - tax). The dashboard now reports the same net profit.
-- LO-3   purchase_orders.number had no UNIQUE index (duplicate order numbers).
-- LO-4   user_permissions.permission had no catalog CHECK (31 keys in constants.ts).
-- LO-8   instance_status() anon EXECUTE is REQUIRED by the connect screen — kept
--        intentionally, with the reason recorded below.
-- MD-18  audit_logs lookup indexes; pg_cron retention left commented (extension
--        is not used anywhere in this repository).
-- DR     admin_restore_backup now covers every operational table, not just the
--        reference catalog, still in one validated, transactional RPC.
--
-- Every redefined SECURITY DEFINER function pins an explicit search_path:
-- get_dashboard uses public, pg_temp; audit_trigger and admin_restore_backup
-- keep the stricter '' with fully qualified references.

-- ----------------------------------------------------------------------------
-- MD-17 — dashboard profit parity with report_profit
-- ----------------------------------------------------------------------------
-- Verbatim copy of the current get_dashboard definition; the only logic change
-- is v_tax + the profit_estimate expression (v_sales - v_tax instead of v_sales),
-- matching report_profit's net_sales basis. Grants are re-asserted below.
create or replace function public.get_dashboard(p_from timestamptz, p_to timestamptz, p_tz text default 'Africa/Cairo')
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_sales numeric(12,2);
  v_tax numeric(12,2);
  v_count int;
  v_completed int;
  v_pending int;
  v_cancelled int;
  v_expenses numeric(12,2);
  v_cogs numeric(12,2);
begin
  perform public.assert_perm('dashboard.view');

  select coalesce(sum(total), 0), coalesce(sum(tax), 0), count(*) into v_sales, v_tax, v_count
  from orders where status <> 'cancelled' and created_at >= p_from and created_at < p_to;

  select count(*) into v_completed from orders
  where status = 'completed' and created_at >= p_from and created_at < p_to;

  select count(*) into v_pending from orders
  where status in ('draft','confirmed','sent_to_kitchen','preparing','ready')
    and created_at >= p_from and created_at < p_to;

  select count(*) into v_cancelled from orders
  where status = 'cancelled' and created_at >= p_from and created_at < p_to;

  select coalesce(sum(amount), 0) into v_expenses from expenses
  where expense_date >= (p_from at time zone p_tz)::date
    and expense_date <= (p_to at time zone p_tz)::date;

  select coalesce(sum(oi.cost_snapshot * oi.quantity), 0) into v_cogs
  from order_items oi join orders o on o.id = oi.order_id
  where o.status <> 'cancelled' and o.created_at >= p_from and o.created_at < p_to;

  return jsonb_build_object(
    'sales', v_sales,
    'orders_count', v_count,
    'completed', v_completed,
    'pending', v_pending,
    'cancelled', v_cancelled,
    'avg_order', case when v_count > 0 then round(v_sales / v_count, 2) else 0 end,
    'expenses', v_expenses,
    'cogs', v_cogs,
    'profit_estimate', (v_sales - v_tax) - v_cogs - v_expenses,
    'active_staff', coalesce((select count(distinct employee_id) from attendance
      where work_date = current_date and check_in is not null), 0),
    'best_products', coalesce((
      select jsonb_agg(x) from (
        select oi.name_snapshot as name, sum(oi.quantity)::int as qty, sum(oi.line_total) as sales
        from order_items oi join orders o on o.id = oi.order_id
        where o.status <> 'cancelled' and o.created_at >= p_from and o.created_at < p_to
        group by oi.name_snapshot order by qty desc limit 5
      ) x
    ), '[]'::jsonb),
    'low_stock', coalesce((
      select jsonb_agg(x) from (
        select id, name_ar as name, quantity, min_stock, unit
        from ingredients where is_active and quantity <= min_stock
        order by quantity / greatest(min_stock, 0.001) asc limit 5
      ) x
    ), '[]'::jsonb)
  );
end;
$$;

revoke execute on function public.get_dashboard(timestamptz, timestamptz, text) from public, anon;
grant execute on function public.get_dashboard(timestamptz, timestamptz, text) to authenticated;

-- ----------------------------------------------------------------------------
-- LO-3 — unique purchase order numbers (defensive, idempotent)
-- ----------------------------------------------------------------------------
do $$
declare v_dupes bigint;
begin
  select count(*) into v_dupes from (
    select number from public.purchase_orders
    where number is not null
    group by number having count(*) > 1
  ) d;
  if v_dupes > 0 then
    -- Do NOT abort an otherwise valid migration on dirty historical data.
    raise notice 'LO-3 SKIPPED: % duplicate purchase_orders.number value(s). Inspect with: select number, count(*) from public.purchase_orders where number is not null group by number having count(*) > 1; reconcile the duplicates, then re-run this migration.', v_dupes;
  else
    create unique index if not exists purchase_orders_number_key
      on public.purchase_orders (number);
  end if;
end $$;

-- ----------------------------------------------------------------------------
-- LO-4 — 31-key permission catalog CHECK (defensive, idempotent)
-- ----------------------------------------------------------------------------
do $$
declare
  v_allowed text[] := array[
    'dashboard.view','pos.use','orders.view','orders.cancel','orders.refund',
    'tables.manage','kds.use','menu.view','menu.manage','inventory.view',
    'inventory.manage','purchases.view','purchases.manage','suppliers.view',
    'suppliers.manage','customers.view','customers.manage','expenses.view',
    'expenses.manage','cash.manage','cash.review','employees.view',
    'employees.manage','attendance.view','attendance.manage','reports.view',
    'users.manage','settings.manage','device.manage','backup.manage','audit.view'
  ];
  v_bad bigint;
begin
  select count(*) into v_bad from public.user_permissions
  where permission is null or not (permission = any(v_allowed));
  if v_bad > 0 then
    -- Unknown keys are usually custom perms from an older install; log and skip
    -- rather than aborting the whole migration. See NOTICE for the cleanup SQL.
    raise notice 'LO-4 SKIPPED: % user_permissions row(s) use keys outside the 31-key catalog. Inspect with: select distinct permission from public.user_permissions where permission is not null and not (permission = any(ARRAY[''dashboard.view'',''pos.use'',''orders.view'',''orders.cancel'',''orders.refund'',''tables.manage'',''kds.use'',''menu.view'',''menu.manage'',''inventory.view'',''inventory.manage'',''purchases.view'',''purchases.manage'',''suppliers.view'',''suppliers.manage'',''customers.view'',''customers.manage'',''expenses.view'',''expenses.manage'',''cash.manage'',''cash.review'',''employees.view'',''employees.manage'',''attendance.view'',''attendance.manage'',''reports.view'',''users.manage'',''settings.manage'',''device.manage'',''backup.manage'',''audit.view''])); reconcile them, then re-run this migration.', v_bad;
  elsif not exists (
    select 1 from pg_constraint
    where conrelid = 'public.user_permissions'::regclass
      and conname = 'user_permissions_permission_check'
  ) then
    alter table public.user_permissions add constraint user_permissions_permission_check
      check (permission in (
        'dashboard.view','pos.use','orders.view','orders.cancel','orders.refund',
        'tables.manage','kds.use','menu.view','menu.manage','inventory.view',
        'inventory.manage','purchases.view','purchases.manage','suppliers.view',
        'suppliers.manage','customers.view','customers.manage','expenses.view',
        'expenses.manage','cash.manage','cash.review','employees.view',
        'employees.manage','attendance.view','attendance.manage','reports.view',
        'users.manage','settings.manage','device.manage','backup.manage','audit.view'
      ));
  end if;
end $$;

-- ----------------------------------------------------------------------------
-- LO-8 — instance_status(): anon EXECUTE is intentionally retained
-- ----------------------------------------------------------------------------
-- src/renderer/src/pages/AuthScreens.tsx probes the database on the very first
-- "connect" screen with a throwaway Supabase client that has NO session
-- (auth.persistSession: false) and calls probe.rpc('instance_status') before any
-- user can sign in; src/renderer/src/lib/auth.tsx runs the same unauthenticated
-- probe on every startup to choose the connect / setup / login phase. Revoking
-- EXECUTE from anon here would break first-run bootstrap with a permission
-- error (or a misleading connect.schemaHint).
-- The function only exposes schema_ready / has_users / restaurant_name — no
-- personal data — so anon read access is safe and stays granted.
grant execute on function public.instance_status() to anon, authenticated;

-- ----------------------------------------------------------------------------
-- MD-18 — audit_logs lookup indexes
-- ----------------------------------------------------------------------------
-- entity/entity_id lookups (audit trail drill-down) previously did a seq scan.
create index if not exists audit_logs_entity_entity_id_idx
  on public.audit_logs (entity, entity_id);
-- schema.sql already has audit_created_idx on (created_at desc); Postgres can
-- scan it backwards, but MD-18 asks for the canonical ascending index too.
create index if not exists audit_logs_created_at_idx
  on public.audit_logs (created_at);

-- pg_cron is not used anywhere in this repository, so the extension is NOT
-- enabled here. Retention is ready to run if an operator deliberately installs
-- it in the extensions schema:
--
--   create extension if not exists pg_cron with schema extensions;
--   select extensions.cron.schedule(
--     'sushi-rolls-audit-retention',
--     'delete from public.audit_logs where created_at < now() - interval ''90 days'';',
--     '0 3 * * *'
--   );
--   -- inspect: select * from extensions.cron.job order by jobid;

-- ----------------------------------------------------------------------------
-- Prerequisite for the expanded backup RPC: audit_trigger() must not assume
-- every audited table has an "id" column (user_permissions has a composite
-- (user_id, permission) key and trg_audit_perms already fires on it). Using
-- to_jsonb(NEW)->>'id' is behaviour-identical for tables that do have an id
-- and yields NULL instead of "record new has no field id" otherwise.
-- ----------------------------------------------------------------------------
create or replace function public.audit_trigger()
returns trigger language plpgsql security definer
set search_path = ''
as $$
declare
  v_id text;
begin
  if tg_op = 'DELETE' then
    v_id := coalesce(to_jsonb(old)->>'id', '');
  else
    v_id := coalesce(to_jsonb(new)->>'id', '');
  end if;
  insert into public.audit_logs (user_id, action, entity, entity_id, details)
  values (
    auth.uid(),
    lower(tg_op),
    tg_table_name,
    v_id,
    case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end
  );
  return coalesce(new, old);
end;
$$;

-- ----------------------------------------------------------------------------
-- DR — full operational backup / restore (single atomic RPC)
-- ----------------------------------------------------------------------------
-- Payload (BackupFile written by exportBackup):
-- {
--   "app": "sushi-rolls", "version": 1, "exported_at": "<iso>",
--   "tables": { <all 29 table names>: [...] },
--   "settings": [{ "key": "...", "value": <any jsonb> }]
-- }
--
-- Unknown tables and unknown columns are REJECTED (not silently ignored).
-- Rows are upserted by their key (id, or (user_id, permission) for perms, or
-- key for settings) inside one transaction, parents before children.
--
-- FKs to tables outside this backup are handled explicitly, never left to
-- fail midway:
--   * profiles.id -> auth.users(id): auth is managed by Supabase Auth and is
--     not part of a JSON backup. Profiles without an auth user are SKIPPED
--     (with a NOTICE and a rows_skipped count); when restoring into the same
--     installation the auth user exists and the profile is updated normally.
--   * attendance.device_id -> attendance_devices and
--     attendance.check_in_event_id/check_out_event_id -> attendance_events:
--     neither the device registry nor the resolved event ledger is part of a
--     JSON backup, and DB triggers reject device attendance without them. Such
--     rows are SKIPPED (NOTICE + rows_skipped), never partially restored.
--   * orders.order_number / purchase_orders.number are UNIQUE sequence values.
--     When a number is already taken by a different row in the target store the
--     backed-up number is dropped so the local sequence assigns a free one
--     (counted in sequence_numbers_reassigned).
-- Every other FK target is itself restored earlier in v_order; unresolvable
-- optional links are nulled, unresolvable required links skip only that row.
create or replace function public.admin_restore_backup(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_allowed_columns jsonb := jsonb_build_object(
    'settings',            '["key","value"]'::jsonb,
    'categories',          '["id","name_ar","name_en","sort_order","is_active","created_at"]'::jsonb,
    'products',            '["id","category_id","name_ar","name_en","description_ar","description_en","price","cost","sku","image_url","is_available","is_popular","is_archived","sort_order","created_at","updated_at"]'::jsonb,
    'product_variants',    '["id","product_id","name_ar","name_en","price_delta","is_default","sort_order"]'::jsonb,
    'product_extras',      '["id","name_ar","name_en","price","ingredient_id","ingredient_qty","is_active","sort_order"]'::jsonb,
    'suppliers',           '["id","name","phone","address","contact_person","notes","balance","created_at"]'::jsonb,
    'ingredients',         '["id","name_ar","name_en","sku","category","unit","quantity","min_stock","purchase_cost","supplier_id","expiry_date","storage_location","is_active","created_at","updated_at"]'::jsonb,
    'recipes',             '["id","product_id","notes"]'::jsonb,
    'recipe_items',        '["id","recipe_id","ingredient_id","quantity"]'::jsonb,
    'customers',           '["id","name","phone","address","notes","total_orders","total_spending","last_order_at","created_at"]'::jsonb,
    'restaurant_tables',   '["id","number","capacity","zone","status","waiter_id","pos_x","pos_y","created_at"]'::jsonb,
    'expense_categories',  '["id","name_ar","name_en","is_active"]'::jsonb,
    'employees',           '["id","profile_id","full_name","job_title","phone","salary","hire_date","is_active","created_at"]'::jsonb,
    -- Operational tables (DR coverage). Column lists mirror SELECT * exactly.
    'profiles',            '["id","username","full_name","role","is_active","created_at"]'::jsonb,
    'user_permissions',    '["user_id","permission","allowed"]'::jsonb,
    'login_history',       '["id","user_id","username","success","user_agent","created_at"]'::jsonb,
    'audit_logs',          '["id","user_id","action","entity","entity_id","details","created_at"]'::jsonb,
    'stock_movements',     '["id","ingredient_id","delta","type","reference_type","reference_id","unit_cost","note","created_by","created_at"]'::jsonb,
    'cash_shifts',         '["id","user_id","opened_at","closed_at","opening_balance","expected_balance","closing_balance","difference","total_sales","notes","status"]'::jsonb,
    'cash_transactions',   '["id","shift_id","type","amount","reference_order","note","created_by","created_at"]'::jsonb,
    'expenses',            '["id","category_id","description","amount","expense_date","payment_method","created_by","created_at"]'::jsonb,
    'purchase_orders',     '["id","number","supplier_id","status","total","paid","notes","created_by","created_at","received_at"]'::jsonb,
    'purchase_order_items','["id","purchase_order_id","ingredient_id","quantity","unit_cost","total"]'::jsonb,
    'attendance',          '["id","employee_id","check_in","check_out","work_date","note","source","device_id","check_in_event_id","check_out_event_id","updated_at"]'::jsonb,
    'orders',              '["id","order_number","status","order_type","table_id","customer_id","customer_name","customer_phone","customer_address","cashier_id","waiter_id","subtotal","discount_type","discount_value","discount","tax_rate","tax","total","payment_status","payment_method","notes","cancel_reason","cancelled_by","cancelled_at","inventory_deducted_at","shift_id","created_at","updated_at","completed_at"]'::jsonb,
    'order_items',         '["id","order_id","product_id","name_snapshot","variant_name","unit_price","cost_snapshot","quantity","notes","line_total"]'::jsonb,
    'order_item_extras',   '["id","order_item_id","extra_id","name_snapshot","price","quantity"]'::jsonb,
    'payments',            '["id","order_id","method","amount","reference","shift_id","created_by","created_at"]'::jsonb,
    'refunds',             '["id","order_id","payment_id","amount","reason","created_by","created_at"]'::jsonb
  );
  -- Columns with a database default that are NOT NULL: fill them when an
  -- older/partial backup omits them. A missing required column without a safe
  -- default (e.g. name_ar) is left NULL and fails loudly at insert time.
  v_defaults jsonb := jsonb_build_object(
    'settings',           '{}'::jsonb,
    'categories',         jsonb_build_object('sort_order', 0, 'is_active', true, 'created_at', now()),
    'products',           jsonb_build_object('price', 0, 'cost', 0, 'is_available', true,
                            'is_popular', false, 'is_archived', false, 'sort_order', 0,
                            'created_at', now(), 'updated_at', now()),
    'product_variants',   jsonb_build_object('price_delta', 0, 'is_default', false, 'sort_order', 0),
    'product_extras',     jsonb_build_object('price', 0, 'ingredient_qty', 0, 'is_active', true, 'sort_order', 0),
    'suppliers',          jsonb_build_object('balance', 0, 'created_at', now()),
    'ingredients',        jsonb_build_object('unit', 'كجم', 'quantity', 0, 'min_stock', 0,
                            'purchase_cost', 0, 'is_active', true, 'created_at', now(), 'updated_at', now()),
    'recipes',            '{}'::jsonb,
    'recipe_items',       '{}'::jsonb,
    'customers',          jsonb_build_object('total_orders', 0, 'total_spending', 0, 'created_at', now()),
    'restaurant_tables',  jsonb_build_object('capacity', 4, 'zone', 'الصالة', 'status', 'available',
                            'pos_x', 0, 'pos_y', 0, 'created_at', now()),
    'expense_categories', jsonb_build_object('is_active', true),
    'employees',          jsonb_build_object('salary', 0, 'is_active', true, 'created_at', now()),
    -- Operational defaults (match schema.sql / zkteco migration).
    'profiles',           jsonb_build_object('is_active', true, 'created_at', now()),
    'user_permissions',   jsonb_build_object('allowed', true),
    'login_history',      jsonb_build_object('success', true, 'created_at', now()),
    'audit_logs',         jsonb_build_object('created_at', now()),
    'stock_movements',    jsonb_build_object('created_at', now()),
    'cash_shifts',        jsonb_build_object('opened_at', now(), 'opening_balance', 0,
                            'total_sales', 0, 'status', 'open'),
    'cash_transactions',  jsonb_build_object('created_at', now()),
    'expenses',           jsonb_build_object('expense_date', current_date, 'created_at', now()),
    'purchase_orders',    jsonb_build_object('status', 'draft', 'total', 0, 'paid', 0, 'created_at', now()),
    'purchase_order_items', jsonb_build_object('unit_cost', 0, 'total', 0),
    'attendance',         jsonb_build_object('check_in', now(), 'work_date', current_date,
                            'source', 'manual', 'updated_at', now()),
    'orders',             jsonb_build_object('status', 'draft', 'order_type', 'dine_in',
                            'subtotal', 0, 'discount_value', 0, 'discount', 0, 'tax_rate', 0,
                            'tax', 0, 'total', 0, 'payment_status', 'unpaid',
                            'created_at', now(), 'updated_at', now()),
    'order_items',        jsonb_build_object('unit_price', 0, 'cost_snapshot', 0, 'line_total', 0),
    'order_item_extras',  jsonb_build_object('price', 0, 'quantity', 1),
    'payments',           jsonb_build_object('created_at', now()),
    'refunds',            jsonb_build_object('created_at', now())
  );
  -- Parent-before-child order. settings uses "key", user_permissions uses its
  -- composite PK; every other table is conflicted on "id".
  v_order text[] := array[
    'settings','profiles','user_permissions','login_history',
    'suppliers','categories','ingredients','expense_categories','customers',
    'restaurant_tables','employees','products','product_variants','product_extras',
    'recipes','recipe_items','cash_shifts','stock_movements','expenses',
    'purchase_orders','purchase_order_items','attendance','orders','order_items',
    'order_item_extras','payments','refunds','cash_transactions','audit_logs'
  ];
  -- Required FK targets: a row whose target is absent is skipped (counted in
  -- rows_skipped) instead of breaking the transaction. profiles -> auth.users is
  -- checked separately because it lives outside the public schema.
  v_required_refs jsonb := jsonb_build_object(
    'user_permissions',      jsonb_build_object('user_id', 'profiles'),
    'cash_shifts',           jsonb_build_object('user_id', 'profiles'),
    'attendance',            jsonb_build_object('employee_id', 'employees'),
    'order_items',           jsonb_build_object('order_id', 'orders'),
    'order_item_extras',     jsonb_build_object('order_item_id', 'order_items'),
    'payments',              jsonb_build_object('order_id', 'orders'),
    'refunds',               jsonb_build_object('order_id', 'orders'),
    'cash_transactions',     jsonb_build_object('shift_id', 'cash_shifts'),
    'stock_movements',       jsonb_build_object('ingredient_id', 'ingredients'),
    'purchase_orders',       jsonb_build_object('supplier_id', 'suppliers'),
    'purchase_order_items',  jsonb_build_object('purchase_order_id', 'purchase_orders', 'ingredient_id', 'ingredients'),
    'recipes',               jsonb_build_object('product_id', 'products'),
    'recipe_items',          jsonb_build_object('recipe_id', 'recipes', 'ingredient_id', 'ingredients'),
    'product_variants',      jsonb_build_object('product_id', 'products')
  );
  -- Optional FK targets: unresolvable links are nulled and counted.
  -- attendance device/event tables are deliberately NOT backed up (they are
  -- device configuration); device-linked attendance rows are skipped earlier
  -- instead of being half-restored with nulled device/event links.
  v_optional_refs jsonb := jsonb_build_object(
    'employees',         jsonb_build_object('profile_id', 'profiles'),
    'restaurant_tables', jsonb_build_object('waiter_id', 'profiles'),
    'login_history',     jsonb_build_object('user_id', 'profiles'),
    'audit_logs',        jsonb_build_object('user_id', 'profiles'),
    'ingredients',       jsonb_build_object('supplier_id', 'suppliers'),
    'product_extras',    jsonb_build_object('ingredient_id', 'ingredients'),
    'expenses',          jsonb_build_object('category_id', 'expense_categories', 'created_by', 'profiles'),
    'purchase_orders',   jsonb_build_object('created_by', 'profiles'),
    'stock_movements',   jsonb_build_object('created_by', 'profiles'),
    'orders',            jsonb_build_object('table_id', 'restaurant_tables', 'customer_id', 'customers',
                           'cashier_id', 'profiles', 'waiter_id', 'profiles', 'cancelled_by', 'profiles',
                           'shift_id', 'cash_shifts'),
    'order_items',       jsonb_build_object('product_id', 'products'),
    'order_item_extras', jsonb_build_object('extra_id', 'product_extras'),
    'payments',          jsonb_build_object('shift_id', 'cash_shifts', 'created_by', 'profiles'),
    'refunds',           jsonb_build_object('payment_id', 'payments', 'created_by', 'profiles'),
    'cash_transactions', jsonb_build_object('reference_order', 'orders', 'created_by', 'profiles')
  );
  v_permissions text[] := array[
    'dashboard.view','pos.use','orders.view','orders.cancel','orders.refund',
    'tables.manage','kds.use','menu.view','menu.manage','inventory.view',
    'inventory.manage','purchases.view','purchases.manage','suppliers.view',
    'suppliers.manage','customers.view','customers.manage','expenses.view',
    'expenses.manage','cash.manage','cash.review','employees.view',
    'employees.manage','attendance.view','attendance.manage','reports.view',
    'users.manage','settings.manage','device.manage','backup.manage','audit.view'
  ];
  -- bigserial (bigint) primary keys — JSON carries a number, not a UUID string.
  v_bigint_tables text[] := array['login_history','stock_movements','cash_transactions','audit_logs'];
  v_uuid_regex text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  v_int_regex text := '^[0-9]+$';
  v_table text;
  v_ref text;
  v_target text;
  v_conflict_cols text[];
  v_conflict_sql text;
  v_rows jsonb;
  v_row jsonb;
  v_merged jsonb;
  v_key text;
  v_cols text;
  v_select text;
  v_update text;
  v_sql text;
  v_count integer;
  v_total integer := 0;
  v_nulled integer := 0;
  v_skipped integer := 0;
  v_renumbered integer := 0;
  v_seq_col text;
  v_skip boolean;
  v_skip_reason text;
  v_exists boolean;
  v_summary jsonb := '{}'::jsonb;
begin
  perform public.assert_perm('backup.manage');

  if jsonb_typeof(p_payload) is distinct from 'object' then
    raise exception 'INVALID_BACKUP_PAYLOAD' using errcode = '22023';
  end if;
  if exists (
    select 1 from jsonb_object_keys(p_payload) k
    where k not in ('app','version','exported_at','tables','settings')
  ) then
    raise exception 'INVALID_BACKUP_FIELDS' using errcode = '22023';
  end if;
  if p_payload ? 'app' and p_payload ->> 'app' <> 'sushi-rolls' then
    raise exception 'INVALID_BACKUP_APP' using errcode = '22023';
  end if;
  if p_payload ? 'version' and p_payload ->> 'version' <> '1' then
    raise exception 'INVALID_BACKUP_VERSION' using errcode = '22023';
  end if;
  if jsonb_typeof(p_payload -> 'tables') is distinct from 'object' then
    raise exception 'BACKUP_TABLES_REQUIRED' using errcode = '22023';
  end if;
  for v_key in select jsonb_object_keys(p_payload -> 'tables') loop
    -- settings is a top-level array, not a member of "tables".
    if not (v_allowed_columns ? v_key) or v_key = 'settings' then
      raise exception 'UNKNOWN_BACKUP_TABLE:%', v_key using errcode = '22023';
    end if;
  end loop;
  if p_payload ? 'settings' and jsonb_typeof(p_payload -> 'settings') is distinct from 'array' then
    raise exception 'INVALID_BACKUP_SETTINGS' using errcode = '22023';
  end if;

  foreach v_table in array v_order loop
    if v_table = 'settings' then
      v_rows := coalesce(p_payload -> 'settings', '[]'::jsonb);
      v_conflict_cols := array['key'];
    elsif v_table = 'user_permissions' then
      v_rows := coalesce(p_payload -> 'tables' -> v_table, '[]'::jsonb);
      v_conflict_cols := array['user_id','permission'];
    else
      v_rows := coalesce(p_payload -> 'tables' -> v_table, '[]'::jsonb);
      v_conflict_cols := array['id'];
    end if;
    select string_agg(format('%I', k), ', ' order by k)
      into v_conflict_sql from unnest(v_conflict_cols) k;
    if jsonb_typeof(v_rows) is distinct from 'array' then
      raise exception 'INVALID_BACKUP_ROWS:%', v_table using errcode = '22023';
    end if;

    v_count := 0;
    for v_row in select value from jsonb_array_elements(v_rows) loop
      if jsonb_typeof(v_row) is distinct from 'object' then
        raise exception 'INVALID_BACKUP_ROW:%', v_table using errcode = '22023';
      end if;

      for v_key in select jsonb_object_keys(v_row) loop
        if not ((v_allowed_columns -> v_table) ? v_key) then
          raise exception 'UNKNOWN_BACKUP_COLUMN:%.%', v_table, v_key using errcode = '22023';
        end if;
        -- entity_id is free text (audit_logs); bigserial "id" is a JSON number.
        if v_key ~ '(^id$|_id$)' and jsonb_typeof(v_row -> v_key) is distinct from 'null'
           and not (v_table = 'audit_logs' and v_key = 'entity_id')
           and not (v_table = any(v_bigint_tables) and v_key = 'id') then
          if jsonb_typeof(v_row -> v_key) <> 'string'
             or (v_row ->> v_key) !~ v_uuid_regex then
            raise exception 'INVALID_BACKUP_ID:%.%', v_table, v_key using errcode = '22023';
          end if;
        end if;
      end loop;

      if v_table = 'settings' and (
        not (v_row ? 'key') or jsonb_typeof(v_row -> 'key') <> 'string'
        or btrim(v_row ->> 'key') = ''
      ) then
        raise exception 'INVALID_BACKUP_SETTING_KEY' using errcode = '22023';
      end if;
      if v_table = 'settings' and not (v_row ? 'value') then
        raise exception 'MISSING_BACKUP_SETTING_VALUE' using errcode = '22023';
      end if;
      if v_table = 'user_permissions' then
        if not (v_row ? 'user_id') or jsonb_typeof(v_row -> 'user_id') <> 'string'
           or (v_row ->> 'user_id') !~ v_uuid_regex then
          raise exception 'INVALID_BACKUP_ID:user_permissions.user_id' using errcode = '22023';
        end if;
        if not (v_row ? 'permission') or jsonb_typeof(v_row -> 'permission') <> 'string'
           or not ((v_row ->> 'permission') = any(v_permissions)) then
          raise exception 'INVALID_BACKUP_PERMISSION:%', coalesce(v_row ->> 'permission', '') using errcode = '22023';
        end if;
      elsif v_table <> 'settings' then
        if not (v_row ? 'id') then
          raise exception 'MISSING_BACKUP_ID:%', v_table using errcode = '22023';
        end if;
        if v_table = any(v_bigint_tables) then
          if jsonb_typeof(v_row -> 'id') = 'number'
             or (jsonb_typeof(v_row -> 'id') = 'string' and (v_row ->> 'id') ~ v_int_regex) then
            null;
          else
            raise exception 'INVALID_BACKUP_ID:%', v_table using errcode = '22023';
          end if;
        elsif jsonb_typeof(v_row -> 'id') <> 'string' or (v_row ->> 'id') !~ v_uuid_regex then
          raise exception 'INVALID_BACKUP_ID:%', v_table using errcode = '22023';
        end if;
      end if;

      v_merged := coalesce(v_defaults -> v_table, '{}'::jsonb) || v_row;

      -- auth.users is outside this backup: only restore profiles whose auth
      -- identity exists in the target database (same store or already bootstrapped).
      v_skip := false;
      v_skip_reason := null;
      if v_table = 'profiles' and not exists (
        select 1 from auth.users u where u.id = (v_merged ->> 'id')::uuid
      ) then
        v_skip := true;
        v_skip_reason := 'auth.users';
      end if;
      -- Device attendance cannot be restored without the attendance_events
      -- ledger: both _zkteco_validate_attendance() and the deferred event-link
      -- constraint would reject it. Skip the whole row instead of nulling only
      -- the device links (which would turn a device punch into an invalid one).
      if v_table = 'attendance' and (
        coalesce(v_merged ->> 'source', '') = 'device'
        or coalesce(jsonb_typeof(v_merged -> 'device_id'), 'null') <> 'null'
        or coalesce(jsonb_typeof(v_merged -> 'check_in_event_id'), 'null') <> 'null'
        or coalesce(jsonb_typeof(v_merged -> 'check_out_event_id'), 'null') <> 'null'
      ) then
        v_skip := true;
        v_skip_reason := 'attendance_events/attendance_devices (not backed up)';
      end if;
      if v_required_refs ? v_table then
        for v_ref in select jsonb_object_keys(v_required_refs -> v_table) loop
          if v_merged ? v_ref and jsonb_typeof(v_merged -> v_ref) <> 'null' then
            v_target := v_required_refs -> v_table ->> v_ref;
            execute format('select exists (select 1 from public.%I where id = $1::uuid)', v_target)
              into v_exists using v_merged ->> v_ref;
            if not v_exists then
              v_skip := true;
              v_skip_reason := v_target;
            end if;
          end if;
        end loop;
      end if;
      if v_skip then
        v_skipped := v_skipped + 1;
        raise notice 'BACKUP_SKIP: row skipped in public.% (%) because a parent not covered by this backup is missing in the target database.', v_table, coalesce(v_skip_reason, 'parent');
        continue;
      end if;

      -- Null unresolvable OPTIONAL links (profiles, products, shifts, ...).
      if v_optional_refs ? v_table then
        for v_ref in select jsonb_object_keys(v_optional_refs -> v_table) loop
          if v_merged ? v_ref and jsonb_typeof(v_merged -> v_ref) <> 'null' then
            v_target := v_optional_refs -> v_table ->> v_ref;
            execute format('select exists (select 1 from public.%I where id = $1::uuid)', v_target)
              into v_exists using v_merged ->> v_ref;
            if not v_exists then
              v_merged := jsonb_set(v_merged, array[v_ref], 'null'::jsonb);
              v_nulled := v_nulled + 1;
            end if;
          end if;
        end loop;
      end if;

      -- Unique sequence numbers from another store can collide with a
      -- DIFFERENT row here. Drop just that field and let the local sequence
      -- fill it on INSERT (both columns have a nextval default).
      if v_table = 'orders' then
        v_seq_col := 'order_number';
      elsif v_table = 'purchase_orders' then
        v_seq_col := 'number';
      else
        v_seq_col := null;
      end if;
      if v_seq_col is not null and v_merged ? v_seq_col
         and jsonb_typeof(v_merged -> v_seq_col) <> 'null' then
        execute format(
          'select exists (select 1 from public.%I where %I = $1::bigint and id::text <> $2)',
          v_table, v_seq_col
        ) into v_exists using v_merged ->> v_seq_col, v_merged ->> 'id';
        if v_exists then
          v_merged := v_merged - v_seq_col;
          v_renumbered := v_renumbered + 1;
        end if;
      end if;

      -- Identifiers come only from the hardcoded whitelists above, so
      -- format('%I') is safe here. jsonb_populate_record performs the JSON ->
      -- column-type coercion and rejects values that cannot be cast.
      select string_agg(format('%I', k), ', ' order by k)
        into v_cols from jsonb_object_keys(v_merged) k;
      select string_agg(format('(s.r).%I', k), ', ' order by k)
        into v_select from jsonb_object_keys(v_merged) k;
      select string_agg(format('%I = excluded.%I', k, k), ', ' order by k)
        into v_update from jsonb_object_keys(v_merged) k where not (k = any(v_conflict_cols));
      if v_update is null then
        raise exception 'EMPTY_BACKUP_ROW:%', v_table using errcode = '22023';
      end if;

      v_sql := format(
        'insert into public.%1$I (%2$s) select %3$s '
        || 'from (select jsonb_populate_record(null::public.%1$I, $1) as r) s '
        || 'on conflict (%4$s) do update set %5$s',
        v_table, v_cols, v_select, v_conflict_sql, v_update
      );
      execute v_sql using v_merged;
      v_count := v_count + 1;
    end loop;

    v_summary := v_summary || jsonb_build_object(v_table, v_count);
    v_total := v_total + v_count;
  end loop;

  insert into public.audit_logs (user_id, action, entity, entity_id, details)
  values (
    auth.uid(), 'backup.restore', 'backups', null,
    v_summary || jsonb_build_object(
      'rows_upserted', v_total, 'dangling_refs_nulled', v_nulled,
      'rows_skipped', v_skipped, 'sequence_numbers_reassigned', v_renumbered
    )
  );

  return jsonb_build_object(
    'ok', true, 'tables', v_summary,
    'rows_upserted', v_total, 'dangling_refs_nulled', v_nulled,
    'rows_skipped', v_skipped, 'sequence_numbers_reassigned', v_renumbered
  );
end;
$$;

comment on function public.admin_restore_backup(jsonb) is
  'backup.manage only: atomically upserts all 29 operational/reference tables + settings from a v1 sushi-rolls backup; unknown tables/columns are rejected; auth.users and device config are not backed up and unresolvable rows are skipped/nulled with counts.';

revoke all on function public.admin_restore_backup(jsonb) from public, anon;
grant execute on function public.admin_restore_backup(jsonb) to authenticated;
