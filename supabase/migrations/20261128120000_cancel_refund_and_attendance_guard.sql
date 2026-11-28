-- SUSHI ROLLS — 2026-11-28 follow-up hardening
--
-- 1) cancel_order reversed inventory but left paid orders fully paid, so a
--    cancelled cash sale stayed in the till and close_shift reported a fake
--    shortage/surplus. It now reverses the payment ledger as well.
-- 2) Deleting an employee cascaded away every attendance/payroll row with no
--    audit trail. The FK is now RESTRICT and deletes are audited; the app
--    soft-deletes employees (is_active = false) instead.
--
-- Apply after 20261128000200_close_shift_and_order_guards.sql.

-- ----------------------------------------------------------------------------
-- 1. Atomic money + stock reversal on cancellation
-- ----------------------------------------------------------------------------
create or replace function public.cancel_order(p_order uuid, p_reason text)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_order orders%rowtype;
  v_item record;
  v_rec record;
  v_extra record;
  v_payment payments%rowtype;
  v_paid numeric(12,2);
  v_refunded numeric(12,2);
  v_outstanding numeric(12,2);
  v_shift uuid;
begin
  perform public.assert_perm('orders.cancel');
  select * into v_order from orders where id = p_order for update;
  if not found then raise exception 'ORDER_NOT_FOUND'; end if;
  if v_order.status = 'cancelled' then raise exception 'ALREADY_CANCELLED'; end if;
  if v_order.status = 'completed' then raise exception 'USE_REFUND_FOR_COMPLETED'; end if;

  -- Refund whatever is still outstanding (a previous refund_order may have
  -- already returned part of the payment). Audited by trg_audit_refunds.
  select coalesce(sum(amount), 0) into v_paid from payments where order_id = p_order;
  select coalesce(sum(amount), 0) into v_refunded from refunds where order_id = p_order;
  v_outstanding := v_paid - v_refunded;
  if v_outstanding > 0 then
    select * into v_payment from payments where order_id = p_order
      order by created_at, id limit 1;
    insert into refunds (order_id, payment_id, amount, reason, created_by)
    values (
      p_order,
      v_payment.id,
      v_outstanding,
      coalesce(p_reason, '') || ' (إلغاء أوردر)',
      auth.uid()
    );

    -- Post the cash leg to the ORIGINAL shift, not to whichever cashier
    -- happens to be opening a shift now. Negative amount = money out.
    if v_order.payment_method = 'cash' then
      select shift_id into v_shift from payments
      where order_id = p_order and method = 'cash' and shift_id is not null
      order by created_at desc limit 1;
      if v_shift is not null then
        insert into cash_transactions (shift_id, type, amount, reference_order, created_by)
        values (v_shift, 'refund', -v_outstanding, p_order, auth.uid());
      end if;
    end if;

    update orders set payment_status = 'refunded' where id = p_order;
  end if;

  -- Stock reversal (unchanged from the baseline implementation).
  if v_order.inventory_deducted_at is not null then
    for v_item in select * from order_items where order_id = p_order loop
      for v_rec in
        select ri.ingredient_id, ri.quantity * v_item.quantity as qty
        from recipe_items ri
        join recipes r on r.id = ri.recipe_id
        where r.product_id = v_item.product_id
      loop
        update ingredients set quantity = quantity + v_rec.qty, updated_at = now()
        where id = v_rec.ingredient_id;
        insert into stock_movements (ingredient_id, delta, type, reference_type, reference_id, note, created_by)
        values (v_rec.ingredient_id, v_rec.qty, 'reversal', 'order', p_order, 'إرجاع مخزون بعد إلغاء أوردر', auth.uid());
      end loop;
      for v_extra in
        select oie.quantity, pe.ingredient_id, pe.ingredient_qty
        from order_item_extras oie
        join product_extras pe on pe.id = oie.extra_id
        where oie.order_item_id = v_item.id and pe.ingredient_id is not null
      loop
        update ingredients set quantity = quantity + (v_extra.ingredient_qty * v_extra.quantity), updated_at = now()
        where id = v_extra.ingredient_id;
        insert into stock_movements (ingredient_id, delta, type, reference_type, reference_id, note, created_by)
        values (v_extra.ingredient_id, (v_extra.ingredient_qty * v_extra.quantity), 'reversal', 'order', p_order, 'إرجاع إضافة بعد إلغاء أوردر', auth.uid());
      end loop;
    end loop;
  end if;

  update orders set status = 'cancelled', cancel_reason = p_reason,
    cancelled_by = auth.uid(), cancelled_at = now()
  where id = p_order;

  if v_order.table_id is not null then
    update restaurant_tables set status = 'available', waiter_id = null where id = v_order.table_id;
  end if;

  return (select to_jsonb(o) from orders o where o.id = p_order);
end;
$$;

-- ----------------------------------------------------------------------------
-- 2. Attendance history is no longer destroyed with the employee row
-- ----------------------------------------------------------------------------
do $$
declare v_name text;
begin
  select conname into v_name
  from pg_constraint
  where conrelid = 'public.attendance'::regclass
    and confrelid = 'public.employees'::regclass
    and contype = 'f'
    and confdeltype = 'c'
  limit 1;
  if v_name is not null then
    execute format('alter table public.attendance drop constraint %I', v_name);
    alter table public.attendance add constraint attendance_employee_id_fkey
      foreign key (employee_id) references public.employees(id) on delete restrict;
  end if;
end $$;

drop trigger if exists trg_audit_attendance_delete on public.attendance;
create trigger trg_audit_attendance_delete after delete on public.attendance
for each row execute function public.audit_trigger();
