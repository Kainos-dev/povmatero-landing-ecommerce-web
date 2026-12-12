-- =====================================================================
-- Reposición de yerbas: costo y disponibilidad según la última consulta al
-- mayorista, y costos congelados en los pedidos a proveedor.
--
-- 1. public.admin_yerba_replenishment() (solo lectura, solo admins): para cada
--    presentación de yerba, su costo de reposición, de dónde sale y la
--    disponibilidad en el mayorista. Lo usan «Pedidos a proveedor» y el «Valor
--    de reposición de yerbas» de Inicio. Lee lo que ya guardó la sincronización
--    (20261118): nunca consulta al mayorista.
--
--    Costo de reposición, en este orden:
--      mayorista  último precio unitario vigente publicado (el rebajado si hay
--                 rebaja). Vale aunque esté agotado.
--      ultimo     el producto vinculado ya no aparece o publicó un precio
--                 inválido: el último precio válido conocido.
--      manual     sin vinculación (o sin ningún precio conocido): el costo
--                 registrado en variant_costs.
--      null       no hay ningún costo: el panel avisa, nunca lo cuenta como 0.
--    Disponibilidad: disponible | agotado | sin_datos (nunca se consultó o ya no
--    aparece) | sin_vinculo (sin vincular o excluida).
--
-- 2. supplier_order_items.unit_cost / cost_source: el costo se guarda al guardar
--    el pedido, calculado por la base. Después no cambia aunque cambien los
--    precios. Los pedidos anteriores quedan sin costo (null): no se inventa.
--
-- 3. La notificación de prueba escribe la marca como corresponde («povmatero»).
--
-- No modifica precios, costos, stock, pedidos existentes ni la sincronización.
-- Requiere 20261109, 20261115 y 20261118. Se ejecuta UNA vez. Es compatible con
-- el panel ya publicado (se puede aplicar antes de publicar el nuevo).
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 1. Costo y disponibilidad
-- ---------------------------------------------------------------------
-- p_variant_ids null = todas las presentaciones de yerba.
create function private.replenishment_costs(p_variant_ids bigint[] default null)
returns table (variant_id bigint, unit_cost numeric, cost_source text, availability text, missing_since timestamptz)
language sql
stable
set search_path = ''
as $$
  select v.id,
         coalesce(sp.unit_price, h.unit_price, nullif(vc.cost, 0)),
         case when sp.unit_price is not null and sp.missing_since is null then 'mayorista'
              when coalesce(sp.unit_price, h.unit_price) is not null      then 'ultimo'
              when vc.cost > 0                                           then 'manual' end,
         case when sp.id is null                                          then 'sin_vinculo'
              when sp.last_run_id is null or sp.missing_since is not null then 'sin_datos'
              when sp.available                                          then 'disponible'
              else 'agotado' end,
         sp.missing_since
    from public.product_variants v
    join public.products p   on p.id = v.product_id
    join public.categories c on c.id = p.category_id
    left join public.supplier_links l    on l.variant_id = v.id and l.mode = 'sync'
    left join public.supplier_products sp on sp.id = l.supplier_product_id
    left join public.variant_costs vc    on vc.variant_id = v.id
    left join lateral (
      select ph.unit_price
        from public.supplier_price_history ph
       where ph.supplier_product_id = sp.id and ph.unit_price is not null
       order by ph.observed_at desc, ph.id desc
       limit 1
    ) h on sp.unit_price is null
   where case when p_variant_ids is null then c.slug = 'yerbas' else v.id = any (p_variant_ids) end;
$$;

-- { checked_at, stale, items: [{ variant_id, cost, source, availability, missing_since }] }
--   checked_at = última consulta COMPLETA al mayorista (null = nunca).
--   stale      = pasaron más de 36 horas (se salteó al menos una consulta diaria).
create function public.admin_yerba_replenishment()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_checked timestamptz;
begin
  if not private.is_admin() then
    raise exception 'Solo administradores.' using errcode = 'insufficient_privilege';
  end if;
  select max(r.started_at) into v_checked from public.supplier_sync_runs r where r.status = 'ok';
  return jsonb_build_object(
    'checked_at', v_checked,
    'stale', v_checked is null or v_checked < now() - interval '36 hours',
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
               'variant_id', x.variant_id, 'cost', x.unit_cost, 'source', x.cost_source,
               'availability', x.availability, 'missing_since', x.missing_since) order by x.variant_id)
        from private.replenishment_costs() x), '[]'::jsonb));
end;
$$;

revoke all on function private.replenishment_costs(bigint[])     from public, anon, authenticated;
revoke all on function public.admin_yerba_replenishment()        from public, anon, authenticated;
grant execute on function public.admin_yerba_replenishment()     to authenticated;

-- ---------------------------------------------------------------------
-- 2. Costos congelados en los pedidos a proveedor
-- ---------------------------------------------------------------------
alter table public.supplier_order_items
  add column unit_cost   numeric(12, 2) check (unit_cost > 0),
  add column cost_source text check (cost_source in ('mayorista', 'ultimo', 'manual')),
  add constraint supplier_order_items_cost_check check ((unit_cost is null) = (cost_source is null));

comment on column public.supplier_order_items.unit_cost is
  'Costo unitario estimado al guardar el pedido (no cambia después). null = desconocido o pedido anterior a 20261212.';

-- Igual que en 20261109, más el costo de cada línea.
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
               'quantity', i.quantity, 'received_quantity', i.received_quantity,
               'unit_cost', i.unit_cost, 'cost_source', i.cost_source) order by i.id)
        from public.supplier_order_items i where i.supplier_order_id = s.id), '[]'::jsonb))
    from public.supplier_orders s
   where s.id = p_id
$$;

-- Igual que en 20261109, más el costo: lo calcula la base en el momento de
-- guardar (nunca lo manda el panel).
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

  insert into public.supplier_order_items (supplier_order_id, variant_id, product_name, variant_name, quantity, unit_cost, cost_source)
  select v_id, v.id, p.name, nullif(v.name, 'Único'), r.quantity, rc.unit_cost, rc.cost_source
    from jsonb_to_recordset(v_lines) as r (variant_id bigint, quantity integer)
    join public.product_variants v on v.id = r.variant_id
    join public.products p on p.id = v.product_id
    left join private.replenishment_costs(
           (select array_agg((e ->> 'variant_id')::bigint) from jsonb_array_elements(v_lines) e)) rc on rc.variant_id = v.id
   order by r.variant_id;

  return private.supplier_order_summary(v_id);
end;
$$;

-- ---------------------------------------------------------------------
-- 3. Marca en la notificación de prueba (lo demás, igual que en 20261115)
-- ---------------------------------------------------------------------
create or replace function public.admin_push_test()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user    uuid := (select auth.uid());
  v_devices integer;
  v_minute  text := to_char(date_trunc('minute', now()), 'YYYYMMDDHH24MI');
  v_id      bigint;
begin
  if v_user is null or not private.is_admin() then
    raise exception 'Solo los administradores pueden enviar pruebas.'
      using errcode = 'insufficient_privilege', hint = 'admin_only';
  end if;
  select count(*) into v_devices from public.admin_push_subscriptions s
   where s.user_id = v_user and s.disabled_at is null;
  if v_devices = 0 then
    raise exception 'Primero activá las notificaciones en este dispositivo.'
      using errcode = 'check_violation', hint = 'no_devices';
  end if;
  insert into private.push_events (event_key, kind, payload, target_user)
  values ('test:' || v_user || ':' || v_minute, 'prueba', jsonb_build_object(
            'title', 'Notificaciones activadas',
            'body', 'Así vas a ver los pedidos nuevos de povmatero.',
            'url', '/admin/#/notificaciones', 'tag', 'prueba', 'ttl', 600, 'urgency', 'high'), v_user)
  on conflict (event_key) do nothing
  returning id into v_id;
  if v_id is null then
    raise exception 'Ya enviaste una prueba hace instantes. Esperá un minuto.'
      using errcode = 'check_violation', hint = 'rate_limit';
  end if;
  perform private.push_kick();
  return jsonb_build_object('devices', v_devices);
end;
$$;

commit;
