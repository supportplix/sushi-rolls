-- SUSHI ROLLS — financial and role-guard corrections for existing databases.
--
-- Apply AFTER 20261128000100_admin_restore_backup.sql (see apply-migrations.sql).
-- Three fixes:
--   1. close_shift counted the opening balance twice (opening cash transaction
--      plus shift.opening_balance), corrupting expected_balance/difference.
--   2. guard_profile_update only checked rank when `role` changed, so a
--      users.manage holder could deactivate/rename a higher-ranked account
--      through direct PostgREST PATCH, bypassing the admin-users Edge Function.
--   3. submit_order accepted a variant from another product and inactive extras.

-- ----------------------------------------------------------------------------
-- 1. Shift reconciliation
-- ----------------------------------------------------------------------------
create or replace function public.close_shift(p_actual numeric, p_note text default null)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_shift cash_shifts%rowtype;
  v_expected numeric(12,2);
  v_sales numeric(12,2);
begin
  perform public.assert_perm('cash.manage');
  select * into v_shift from cash_shifts
  where user_id = auth.uid() and status = 'open' for update;
  if not found then raise exception 'NO_OPEN_SHIFT'; end if;

  select coalesce(sum(amount), 0) into v_sales from cash_transactions
  where shift_id = v_shift.id and type = 'sale';
  -- open_shift already inserted an 'opening' transaction. Summing all
  -- transactions (except the closing row written below) is the full expected
  -- balance; adding opening_balance again double-counts it.
  select coalesce(sum(amount), 0) into v_expected from cash_transactions
  where shift_id = v_shift.id and type not in ('opening', 'closing');

  update cash_shifts set status = 'closed', closed_at = now(),
    closing_balance = coalesce(p_actual, 0),
    expected_balance = v_expected,
    difference = coalesce(p_actual, 0) - v_expected,
    total_sales = v_sales,
    notes = p_note
  where id = v_shift.id;

  insert into cash_transactions (shift_id, type, amount, note, created_by)
  values (v_shift.id, 'closing', coalesce(p_actual, 0), p_note, auth.uid());

  return (select to_jsonb(s) from cash_shifts s where s.id = v_shift.id);
end;
$$;

-- ----------------------------------------------------------------------------
-- 2. Profile guard: every privileged field respects the caller/target rank
-- ----------------------------------------------------------------------------
create or replace function public.guard_profile_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller_role text;
begin
  -- The admin-users Edge Function authenticates the caller from the signed JWT
  -- and writes with service_role (auth.uid() is NULL). Its own hierarchy check
  -- is authoritative for that path.
  if auth.role() = 'service_role' and auth.uid() is null then
    return new;
  end if;

  if not public.has_perm('users.manage') then
    if new.role <> old.role
       or new.is_active <> old.is_active
       or new.username <> old.username
       or new.id <> old.id then
      raise exception 'PERMISSION_DENIED:users.manage' using errcode = '42501';
    end if;
    return new;
  end if;

  -- users.manage is not a licence to modify a more privileged account. Check
  -- the OLD role too: deactivating/renaming an owner must fail just as surely
  -- as promoting a cashier to owner.
  if new.role is distinct from old.role
     or new.is_active is distinct from old.is_active
     or new.username is distinct from old.username then
    select role into v_caller_role from public.profiles where id = auth.uid();
    if public._role_rank(old.role) > public._role_rank(v_caller_role)
       or public._role_rank(new.role) < 0
       or public._role_rank(new.role) > public._role_rank(v_caller_role) then
      raise exception 'TARGET_NOT_MANAGEABLE' using errcode = '42501';
    end if;
  end if;

  return new;
end;
$$;

-- ----------------------------------------------------------------------------
-- 3. submit_order: variant must belong to the product; extras must be active
-- ----------------------------------------------------------------------------
create or replace function public.submit_order(p_payload jsonb, p_options jsonb default '{}'::jsonb)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_item jsonb;
  v_extra jsonb;
  v_product products%rowtype;
  v_variant record;
  v_ex record;
  v_price numeric(12,2);
  v_cost numeric(12,2);
  v_extras_total numeric(12,2);
  v_line numeric(12,2);
  v_subtotal numeric(12,2) := 0;
  v_discount_type text := nullif(p_payload->>'discount_type', '');
  v_discount_value numeric(12,2) := coalesce(nullif(p_payload->>'discount_value', '')::numeric, 0);
  v_discount numeric(12,2) := 0;
  v_tax_rate numeric(5,2) := 0;
  v_tax numeric(12,2) := 0;
  v_total numeric(12,2);
  v_tax_cfg jsonb;
  v_order_id uuid;
  v_order_number bigint;
  v_item_id uuid;
  v_qty int;
  v_exqty int;
  v_customer_id uuid := nullif(p_payload->>'customer_id', '')::uuid;
  v_table_id uuid := nullif(p_payload->>'table_id', '')::uuid;
  v_status text := 'draft';
  v_payment_method text := nullif(p_options->>'payment_method', '');
  v_paid numeric(12,2) := coalesce(nullif(p_options->>'paid_amount', '')::numeric, 0);
  v_send boolean := coalesce((p_options->>'send_to_kitchen')::boolean, false);
  v_payment_status text := 'unpaid';
  v_shift uuid;
  v_customer_name text := nullif(p_payload->>'customer_name', '');
  v_customer_phone text := nullif(p_payload->>'customer_phone', '');
  v_result jsonb;
begin
  perform public.assert_perm('pos.use');
  if jsonb_array_length(coalesce(p_payload->'items', '[]'::jsonb)) = 0 then
    raise exception 'EMPTY_ORDER';
  end if;
  if coalesce(nullif(p_payload->>'order_type', ''), 'dine_in') not in ('dine_in','takeaway','delivery') then
    raise exception 'INVALID_ORDER_TYPE';
  end if;

  select value into v_tax_cfg from settings where key = 'tax';
  if coalesce((v_tax_cfg->>'enabled')::boolean, false) then
    v_tax_rate := coalesce((v_tax_cfg->>'rate')::numeric, 0);
  end if;

  if v_customer_id is null and v_customer_phone is not null then
    select id into v_customer_id from customers where phone = v_customer_phone limit 1;
    if v_customer_id is null and v_customer_name is not null then
      insert into customers (name, phone) values (v_customer_name, v_customer_phone)
      returning id into v_customer_id;
    end if;
  end if;

  insert into orders (
    order_type, table_id, customer_id, customer_name, customer_phone, customer_address,
    cashier_id, waiter_id, discount_type, discount_value, tax_rate, notes
  ) values (
    coalesce(nullif(p_payload->>'order_type', ''), 'dine_in'),
    v_table_id, v_customer_id, v_customer_name, v_customer_phone,
    nullif(p_payload->>'customer_address', ''),
    v_uid, nullif(p_payload->>'waiter_id', '')::uuid,
    v_discount_type, v_discount_value, v_tax_rate, nullif(p_payload->>'notes', '')
  )
  returning id, order_number into v_order_id, v_order_number;

  for v_item in select * from jsonb_array_elements(p_payload->'items')
  loop
    v_qty := greatest(coalesce(nullif(v_item->>'quantity', '')::int, 1), 1);
    select * into v_product from products
    where id = (v_item->>'product_id')::uuid and not is_archived;
    if not found then raise exception 'PRODUCT_NOT_FOUND'; end if;

    v_price := v_product.price;
    v_cost := v_product.cost;
    select * into v_variant from product_variants
    where id = nullif(v_item->>'variant_id', '')::uuid and product_id = v_product.id;
    if nullif(v_item->>'variant_id', '') is not null and not found then
      raise exception 'VARIANT_NOT_FOR_PRODUCT';
    end if;
    if found then
      v_price := v_price + coalesce(v_variant.price_delta, 0);
    end if;

    insert into order_items (order_id, product_id, name_snapshot, variant_name, unit_price, cost_snapshot, quantity, notes, line_total)
    values (
      v_order_id, v_product.id, v_product.name_ar,
      case when v_variant.id is not null then v_variant.name_ar else null end,
      v_price, v_cost, v_qty, nullif(v_item->>'notes', ''), 0
    )
    returning id into v_item_id;

    v_extras_total := 0;
    if v_item ? 'extras' then
      for v_extra in select * from jsonb_array_elements(v_item->'extras')
      loop
        v_exqty := greatest(coalesce(nullif(v_extra->>'quantity', '')::int, 1), 1);
        if nullif(v_extra->>'extra_id', '') is not null then
          select * into v_ex from product_extras
          where id = (v_extra->>'extra_id')::uuid and is_active;
          if not found then raise exception 'EXTRA_NOT_AVAILABLE'; end if;
          insert into order_item_extras (order_item_id, extra_id, name_snapshot, price, quantity)
          values (v_item_id, v_ex.id, v_ex.name_ar, v_ex.price, v_exqty);
          v_extras_total := v_extras_total + (v_ex.price * v_exqty);
        end if;
      end loop;
    end if;

    v_line := (v_price + v_extras_total) * v_qty;
    update order_items set line_total = v_line where id = v_item_id;
    v_subtotal := v_subtotal + v_line;
  end loop;

  if v_discount_type = 'percent' then
    v_discount := least(greatest(v_discount_value, 0), 100) * v_subtotal / 100;
  elsif v_discount_type = 'fixed' then
    v_discount := least(greatest(v_discount_value, 0), v_subtotal);
  else
    v_discount := 0;
  end if;

  if coalesce((v_tax_cfg->>'enabled')::boolean, false) and v_tax_rate > 0 then
    if coalesce((v_tax_cfg->>'inclusive')::boolean, false) then
      v_tax := round((v_subtotal - v_discount) * v_tax_rate / (100 + v_tax_rate), 2);
      v_total := v_subtotal - v_discount;
    else
      v_tax := round((v_subtotal - v_discount) * v_tax_rate / 100, 2);
      v_total := v_subtotal - v_discount + v_tax;
    end if;
  else
    v_total := v_subtotal - v_discount;
  end if;

  select id into v_shift from cash_shifts where user_id = v_uid and status = 'open' limit 1;

  if v_paid > 0 and v_payment_method is not null then
    if v_paid > v_total then v_paid := v_total; end if;
    insert into payments (order_id, method, amount, shift_id, created_by)
    values (v_order_id, v_payment_method, v_paid, v_shift, v_uid);
    if v_shift is not null and v_payment_method = 'cash' then
      insert into cash_transactions (shift_id, type, amount, reference_order, created_by)
      values (v_shift, 'sale', v_paid, v_order_id, v_uid);
    end if;
  end if;

  if v_paid >= v_total and v_total > 0 then
    v_payment_status := 'paid';
  elsif v_paid > 0 then
    v_payment_status := 'partial';
  elsif v_total = 0 then
    v_payment_status := 'paid';
  end if;

  if v_send then
    v_status := 'sent_to_kitchen';
  end if;

  update orders set
    subtotal = v_subtotal, discount = v_discount, tax = v_tax, total = v_total,
    payment_status = v_payment_status, payment_method = v_payment_method,
    status = v_status, shift_id = v_shift
  where id = v_order_id;

  if v_send then
    perform public._deduct_inventory(v_order_id);
    update orders set status = 'sent_to_kitchen' where id = v_order_id;
  end if;

  if v_table_id is not null and v_status <> 'draft' then
    update restaurant_tables set status = 'occupied' where id = v_table_id;
  end if;

  if v_customer_id is not null then
    update customers set total_orders = total_orders + 1,
      total_spending = total_spending + v_total, last_order_at = now()
    where id = v_customer_id;
  end if;

  select to_jsonb(o) into v_result from orders o where o.id = v_order_id;
  return v_result;
end;
$$;
