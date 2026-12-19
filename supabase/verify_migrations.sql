-- Read-only. Run in Supabase SQL Editor to confirm the database objects used by
-- v1.0.30 + the optional trash feature exist. Returns OK / MISSING per object.

with expected(label, present) as (
  select 'schema baseline: attendance_devices', to_regclass('public.attendance_devices') is not null
  union all select 'schema baseline: order_number_seq', to_regclass('public.order_number_seq') is not null
  union all select 'zk 20261124: device_commands', to_regclass('public.device_commands') is not null
  union all select 'zk 20261124: attendance_events', to_regclass('public.attendance_events') is not null
  union all select 'hardening: pay_order', to_regprocedure('public.pay_order(uuid,text,numeric,text)') is not null
  union all select 'orders 20261130: daily_number trigger', to_regprocedure('public.assign_order_daily_number()') is not null
  union all select 'orders 20261130: daily_number unique index', to_regclass('public.orders_business_date_daily_number_key') is not null
  union all select 'backup 20261130140000: restore accepts daily numbers', exists (
    select 1 from pg_proc p where p.oid = to_regprocedure('public.admin_restore_backup(jsonb)')
      and pg_get_functiondef(p.oid) like '%daily_numbers_reassigned%'
  )
  union all select 'hardening: refund_order', to_regprocedure('public.refund_order(uuid,numeric,text)') is not null
  union all select 'hardening: one open shift index', exists (
    select 1 from pg_index i join pg_class c on c.oid = i.indrelid
    where c.relname = 'cash_shifts' and i.indisunique and i.indpred is not null
  )
  union all select 'fixes: _role_rank', to_regprocedure('public._role_rank(text)') is not null
  union all select 'fixes: _attendance_work_date', to_regprocedure('public._attendance_work_date()') is not null
  union all select 'fixes: _recalc_order revoked from anon', not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = '_recalc_order'
      and has_function_privilege('anon', p.oid, 'EXECUTE')
  )
  union all select 'backup: admin_restore_backup(jsonb)', to_regprocedure('public.admin_restore_backup(jsonb)') is not null
  union all select 'backup: granted to authenticated', exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'admin_restore_backup'
      and has_function_privilege('authenticated', p.oid, 'EXECUTE')
  )
  union all select 'fixes 20261128000200: close_shift no double count', exists (
    select 1 from pg_proc p where p.oid = to_regprocedure('public.close_shift(numeric,text)')
      and pg_get_functiondef(p.oid) not like '%v_shift.opening_balance + coalesce(sum(amount)%'
  )
  union all select 'fixes 20261128000200: profile rank guard', exists (
    select 1 from pg_proc p where p.oid = to_regprocedure('public.guard_profile_update()')
      and pg_get_functiondef(p.oid) like '%TARGET_NOT_MANAGEABLE%'
  )
  union all select 'guard_profile_update trigger', exists (
    select 1 from pg_trigger t join pg_class c on c.oid = t.tgrelid
    where c.relname = 'profiles' and t.tgname = 'trg_profile_guard' and not t.tgisinternal
  )
  -- Optional trash feature (superadmin_delete.sql + trash.sql)
  union all select 'trash: deleted_rows table', to_regclass('public.deleted_rows') is not null
  union all select 'trash: owner_delete(text,uuid)', to_regprocedure('public.owner_delete(text,uuid)') is not null
  union all select 'trash: owner_restore(bigint)', to_regprocedure('public.owner_restore(bigint)') is not null
  union all select 'trash: owner_delete archives', exists (
    select 1 from pg_proc p where p.oid = to_regprocedure('public.owner_delete(text,uuid)')
      and pg_get_functiondef(p.oid) like '%deleted_rows%'
  )
  -- 20261128130000 backup_and_ledger_hardening
  union all select '20261128130000: dashboard profit excludes tax', exists (
    select 1 from pg_proc p where p.oid = to_regprocedure('public.get_dashboard(timestamptz,timestamptz,text)')
      and pg_get_functiondef(p.oid) like '%(v_sales - v_tax) - v_cogs - v_expenses%'
  )
  union all select '20261128130000: purchase_orders number unique', exists (
    select 1 from pg_indexes where schemaname = 'public' and tablename = 'purchase_orders'
      and indexname = 'purchase_orders_number_key'
  )
  union all select '20261128130000: user_permissions 31-key check', exists (
    select 1 from pg_constraint where conrelid = 'public.user_permissions'::regclass
      and conname = 'user_permissions_permission_check'
  )
  union all select '20261128130000: audit entity/entity_id index', exists (
    select 1 from pg_indexes where schemaname = 'public' and tablename = 'audit_logs'
      and indexname = 'audit_logs_entity_entity_id_idx'
  )
  union all select '20261128130000: audit created_at index', exists (
    select 1 from pg_indexes where schemaname = 'public' and tablename = 'audit_logs'
      and indexname = 'audit_logs_created_at_idx'
  )
  union all select '20261128130000: instance_status anon kept (connect screen)', exists (
    select 1 from pg_proc p where p.oid = to_regprocedure('public.instance_status()')
      and has_function_privilege('anon', p.oid, 'EXECUTE')
  )
  union all select '20261128130000: audit_trigger handles tables without id', exists (
    select 1 from pg_proc p where p.oid = to_regprocedure('public.audit_trigger()')
      and pg_get_functiondef(p.oid) like '%to_jsonb(old)%'
  )
  union all select '20261128130000: backup covers operational tables', exists (
    select 1 from pg_proc p where p.oid = to_regprocedure('public.admin_restore_backup(jsonb)')
      and pg_get_functiondef(p.oid) like '%''order_item_extras''%'
      and pg_get_functiondef(p.oid) like '%''audit_logs''%'
  )
  -- 20261129120000 device user IDs start at 1
  union all select '20261129120000: device user ids start at 1', exists (
    select 1 from pg_proc p where p.oid = to_regprocedure('public.zkteco_reserve_device_user(uuid)')
      and pg_get_functiondef(p.oid) like '%coalesce(max(reserved_id), 0)%'
  )
  -- 20261219090000 offline order replay
  union all select '20261219090000: orders.client_ref column', exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'orders' and column_name = 'client_ref'
  )
  union all select '20261219090000: submit_order keeps sale time and ref', exists (
    select 1 from pg_proc p where p.oid = to_regprocedure('public.submit_order(jsonb,jsonb)')
      and pg_get_functiondef(p.oid) like '%client_ref%'
      and pg_get_functiondef(p.oid) like '%client_created_at%'
  )
)
select label, case when present then 'OK' else 'MISSING' end as status
from expected
order by present, label;
