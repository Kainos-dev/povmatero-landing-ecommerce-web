-- =====================================================================
-- SOLO EN CASO DE EMERGENCIA: deshace 20261212000000_supplier_replenishment.sql.
-- Antes, publicar una versión del panel anterior a esa migración.
--
-- Vuelve a dejar las funciones de pedidos a proveedor como en 20261109 y borra
-- el costo guardado en cada línea (se PIERDE ese dato). No toca pedidos,
-- cantidades, stock, precios, costos ni la sincronización mayorista.
-- La notificación de prueba queda con la marca en minúsculas (solo texto).
-- =====================================================================
begin;

drop function if exists public.admin_yerba_replenishment();

create or replace function private.supplier_order_summary(p_id bigint)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', s.id, 'supplier', s.supplier, 'note', s.note, 'status', s.status,
    'created_at', s.created_at, 'received_at', s.received_at, 'cancelled_at', s.cancelled_at,
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
               'variant_id', i.variant_id, 'product_name', i.product_name, 'variant_name', i.variant_name,
               'quantity', i.quantity, 'received_quantity', i.received_quantity) order by i.id)
        from public.supplier_order_items i where i.supplier_order_id = s.id), '[]'::jsonb))
    from public.supplier_orders s
   where s.id = p_id
$$;

create or replace function public.admin_create_supplier_order(items jsonb, supplier text default null,
                                                   note text default null, client_key uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_key   uuid := admin_create_supplier_order.client_key;
  v_lines jsonb;
  v_id    bigint;
begin
  if not private.is_admin() then
    raise exception 'Solo los administradores pueden hacer pedidos a proveedores.' using errcode = 'insufficient_privilege';
  end if;

  if v_key is not null then
    perform pg_advisory_xact_lock(hashtextextended('povmatero:supplier_order:' || v_key::text, 0));
    select s.id into v_id from public.supplier_orders s where s.client_key = v_key;
    if v_id is not null then
      return private.supplier_order_summary(v_id) || jsonb_build_object('repeated', true);
    end if;
  end if;

  v_lines := private.parse_order_items(items, 100, 9999);

  if exists (select 1 from jsonb_to_recordset(v_lines) as r (variant_id bigint, quantity integer)
              left join public.product_variants v on v.id = r.variant_id where v.id is null) then
    raise exception 'Hay una presentación que no existe.' using errcode = 'check_violation', hint = 'unavailable';
  end if;

  insert into public.supplier_orders (supplier, note, client_key)
  values (left(coalesce(private.clean_text(supplier, 120), ''), 120), left(coalesce(private.clean_text(note, 500), ''), 500), v_key)
  returning id into v_id;

  insert into public.supplier_order_items (supplier_order_id, variant_id, product_name, variant_name, quantity)
  select v_id, v.id, p.name, nullif(v.name, 'Único'), r.quantity
    from jsonb_to_recordset(v_lines) as r (variant_id bigint, quantity integer)
    join public.product_variants v on v.id = r.variant_id
    join public.products p on p.id = v.product_id
   order by r.variant_id;

  return private.supplier_order_summary(v_id);
end;
$$;

drop function if exists private.replenishment_costs(bigint[]);

alter table public.supplier_order_items
  drop constraint if exists supplier_order_items_cost_check,
  drop column if exists unit_cost,
  drop column if exists cost_source;

commit;
