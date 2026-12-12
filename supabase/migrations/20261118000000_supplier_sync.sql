-- =====================================================================
-- Sincronización de costos con el mayorista (Yerbas de la Buena Mayorista).
--
-- Flujo:
--   1. /api/sync-mayorista (Vercel) lee el catálogo público del mayorista por
--      HTTP y llama a supplier_sync_begin → supplier_sync_finish (o _fail).
--   2. supplier_sync_finish guarda la foto del catálogo (supplier_products),
--      el historial de precios (solo cuando cambian) y arma las PROPUESTAS de
--      cambio para cada presentación vinculada (supplier_price_changes).
--   3. Un admin revisa y aplica (supplier_apply_changes) o, si se activa
--      «aplicación automática», se aplican solas las que no tienen alertas.
--
-- Reglas:
--   * Costo = precio unitario publicado por el mayorista (sin descuentos por
--     cantidad ni gastos).
--   * Precio de venta = private.yerba_price(costo) = costo × 1,20 redondeado
--     hacia arriba a $50, idéntica a yerbaPrice() de admin/js/api/quickEdit.js
--     (pruebas de equivalencia en tests/supplier-sync-db-test.cjs).
--   * Precio manual: si el precio actual NO es el de la fórmula para el costo
--     actual (o no hay costo), se actualiza solo el costo y el precio se respeta.
--   * Conflicto: al aplicar o revertir, si el costo o el precio cambiaron desde
--     la consulta, no se toca nada y queda marcado.
--   * Catálogo incompleto o con errores → no cambia nada (ni la foto).
--   * Producto vinculado que desaparece → se conserva el precio; alerta.
--   * Variación de costo > 25 %, agotado, sin costo anterior o precio manual →
--     requiere aprobación manual aunque la aplicación automática esté activada
--     (la automática solo toma propuestas SIN ninguna alerta).
--   * Al aplicar se vuelve a verificar que la vinculación siga vigente, sea al
--     mismo producto del mayorista y la presentación no esté excluida.
--   * La consulta y la aplicación automáticas se instalan DESACTIVADAS.
--   * Nunca toca stock, nombres, imágenes ni descripciones. Solo variantes de
--     la categoría «yerbas».
--
-- Seguridad: todas las tablas son solo de lectura para admins (RLS); anon no
-- ve nada. Toda escritura pasa por funciones SECURITY DEFINER que exigen:
--   * la CLAVE DEL SERVIDOR (encabezado x-povmatero-sync-key, cuyo hash está en
--     private.supplier_server_key). Solo la tiene /api/sync-mayorista en el
--     despliegue de PRODUCCIÓN (variable SUPPLIER_SYNC_KEY de Vercel, solo
--     Production). El navegador, Preview y cualquier otro cliente no la tienen:
--     no pueden consultar, aprobar, revertir, vincular ni configurar nada, aunque
--     usen la sesión de un admin o la clave secreta de Supabase. Sin clave
--     cargada, todo queda bloqueado.
--   * y además: un admin (operaciones del panel, con su sesión) o service_role
--     (tarea diaria). Recibir el catálogo (supplier_sync_finish / _fail) es
--     SOLO del servidor (service_role + clave): un admin no puede mandar precios
--     del mayorista inventados.
--   * Todas toman el mismo candado (pg_advisory_xact_lock): consultar, aplicar,
--     descartar, revertir, vincular, excluir, desvincular y configurar nunca
--     corren a la vez.
--
-- Independiente de las migraciones 20261114–20261117 (no usa nada de ellas).
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 1. Fórmula de precio de venta de yerbas (única fuente en la base)
-- ---------------------------------------------------------------------
-- En centavos enteros, igual que yerbaPrice() del panel:
--   Math.ceil((cents(cost) * 12) / (10 * 50 * 100)) * 50
create or replace function private.yerba_price(p_cost numeric)
returns numeric
language sql
immutable
strict
set search_path = ''
as $$
  select (ceil((round(p_cost * 100) * 12) / 50000.0) * 50)::numeric(12, 2);
$$;

-- ¿Lo llama el servidor con la clave secreta de Supabase (rol service_role)?
create or replace function private.supplier_is_service()
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce((select auth.jwt() ->> 'role'), '') = 'service_role';
$$;

-- Clave del servidor de PRODUCCIÓN. Se guarda solo su hash (SHA-256); la clave
-- vive únicamente en Vercel (SUPPLIER_SYNC_KEY, entorno Production). Preview usa
-- la MISMA base que producción: sin esta clave no puede escribir nada de esta
-- sección. Se carga (o se rota) con supabase/setup/20261118_clave_servidor_sincronizacion.sql.
create table if not exists private.supplier_server_key (
  id          boolean primary key default true check (id),
  key_hash    bytea not null check (length(key_hash) = 32),
  created_at  timestamptz not null default now()
);
revoke all on private.supplier_server_key from public, anon, authenticated, service_role;

-- ¿La llamada trae la clave del servidor? PostgREST pasa los encabezados de la
-- petición en request.headers (nombres en minúscula).
create or replace function private.supplier_server_ok()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  with h as (
    select coalesce(nullif(current_setting('request.headers', true), '')::json ->> 'x-povmatero-sync-key', '') as k
  )
  select exists (
    select 1 from private.supplier_server_key s, h
     where char_length(h.k) >= 32 and s.key_hash = sha256(convert_to(h.k, 'UTF8'))
  );
$$;

create or replace function private.supplier_require_server()
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not private.supplier_server_ok() then
    raise exception 'Esta operación solo la hace el servidor del sitio publicado (producción).'
      using errcode = '42501';
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- 2. Tablas
-- ---------------------------------------------------------------------
-- 2.1 Configuración (una sola fila)
create table if not exists public.supplier_sync_settings (
  id          boolean primary key default true check (id),
  auto_fetch  boolean not null default false,   -- la tarea diaria consulta al mayorista (se activa en el panel)
  auto_apply  boolean not null default false,   -- aplicar sin revisión (solo cambios sin alertas)
  updated_at  timestamptz not null default now(),
  updated_by  uuid references auth.users (id) on delete set null
);
insert into public.supplier_sync_settings (id) values (true) on conflict (id) do nothing;

-- 2.2 Ejecuciones
create table if not exists public.supplier_sync_runs (
  id               bigint generated always as identity primary key,
  trigger          text not null check (trigger in ('cron', 'manual')),
  started_by       uuid references auth.users (id) on delete set null,
  started_at       timestamptz not null default now(),
  finished_at      timestamptz,
  status           text not null default 'running'
                     check (status in ('running', 'ok', 'incompleto', 'error')),
  declared_count   integer,       -- productos que declara el mayorista
  extracted_count  integer,       -- productos leídos
  pages            integer,
  requests         integer,
  message          text,
  stats            jsonb not null default '{}'::jsonb
);
-- Nunca dos ejecuciones a la vez.
create unique index if not exists supplier_sync_runs_one_running
  on public.supplier_sync_runs ((true)) where status = 'running';
create index if not exists supplier_sync_runs_started_idx on public.supplier_sync_runs (started_at desc);

-- 2.3 Catálogo del mayorista (última foto completa)
create table if not exists public.supplier_products (
  id              bigint primary key check (id > 0),     -- id de producto de Tiendanube (persistente)
  sku             text,                                   -- código del mayorista (Y006…)
  gtin            text,
  name            text not null,
  url             text not null,
  grams           integer check (grams is null or grams > 0),
  unit_price      numeric(12, 2) check (unit_price is null or unit_price > 0),   -- null = inválido
  raw_price       text,                                   -- lo publicado, si no fue válido
  available       boolean not null default true,
  quantity_promo  text,                                   -- ej. «4% Comprando 20 o más» (no se aplica)
  kind            text not null default 'yerba' check (kind in ('yerba', 'accesorio')),
  ignored         boolean not null default false,         -- «no lo vendemos»: no aparece como sin vincular
  first_seen_at   timestamptz not null default now(),
  last_seen_at    timestamptz not null default now(),
  missing_since   timestamptz,                            -- no apareció en la última foto completa
  last_run_id     bigint references public.supplier_sync_runs (id) on delete set null
);
create index if not exists supplier_products_sku_idx on public.supplier_products (sku);

-- 2.4 Historial de precios del mayorista (solo cuando cambian)
create table if not exists public.supplier_price_history (
  id                   bigint generated always as identity primary key,
  supplier_product_id  bigint not null references public.supplier_products (id) on delete cascade,
  run_id               bigint references public.supplier_sync_runs (id) on delete set null,
  unit_price           numeric(12, 2),
  available            boolean not null,
  observed_at          timestamptz not null default now()
);
create index if not exists supplier_price_history_product_idx
  on public.supplier_price_history (supplier_product_id, observed_at desc);

-- 2.5 Vinculación presentación ↔ producto del mayorista
--   mode 'sync'   → se sincroniza con supplier_product_id
--   mode 'manual' → excluida: precio manual, nunca se sincroniza
create table if not exists public.supplier_links (
  variant_id           bigint primary key references public.product_variants (id) on delete cascade,
  supplier_product_id  bigint references public.supplier_products (id) on delete restrict,
  mode                 text not null check (mode in ('sync', 'manual')),
  note                 text check (note is null or char_length(note) <= 200),
  created_at           timestamptz not null default now(),
  created_by           uuid references auth.users (id) on delete set null,
  updated_at           timestamptz not null default now(),
  updated_by           uuid references auth.users (id) on delete set null,
  check ((mode = 'sync') = (supplier_product_id is not null))
);
-- Un producto del mayorista abastece a una sola presentación.
create unique index if not exists supplier_links_one_variant
  on public.supplier_links (supplier_product_id) where mode = 'sync';

-- 2.6 Cambios propuestos y aplicados (auditoría)
create table if not exists public.supplier_price_changes (
  id                   bigint generated always as identity primary key,
  run_id               bigint references public.supplier_sync_runs (id) on delete set null,
  variant_id           bigint not null references public.product_variants (id) on delete cascade,
  supplier_product_id  bigint references public.supplier_products (id) on delete set null,
  old_cost             numeric(12, 2),
  new_cost             numeric(12, 2) not null check (new_cost > 0),
  old_price            numeric(12, 2) not null,
  new_price            numeric(12, 2) check (new_price is null or new_price > 0),  -- null = se respeta el precio
  price_mode           text not null check (price_mode in ('formula', 'manual')),
  flags                text[] not null default '{}',
  status               text not null default 'pendiente'
                         check (status in ('pendiente', 'aplicado', 'rechazado', 'revertido', 'reemplazado', 'conflicto')),
  detail               text,
  created_at           timestamptz not null default now(),
  decided_at           timestamptz,
  decided_by           uuid references auth.users (id) on delete set null,
  auto_applied         boolean not null default false,
  reverted_at          timestamptz,
  reverted_by          uuid references auth.users (id) on delete set null
);
create unique index if not exists supplier_price_changes_one_pending
  on public.supplier_price_changes (variant_id) where status = 'pendiente';
create index if not exists supplier_price_changes_variant_idx on public.supplier_price_changes (variant_id, created_at desc);
create index if not exists supplier_price_changes_status_idx on public.supplier_price_changes (status, created_at desc);

-- ---------------------------------------------------------------------
-- 3. Permisos: solo lectura para admins; nada para anon
-- ---------------------------------------------------------------------
revoke all on public.supplier_sync_settings, public.supplier_sync_runs, public.supplier_products,
              public.supplier_price_history, public.supplier_links, public.supplier_price_changes
  from public, anon, authenticated;
grant select on public.supplier_sync_settings, public.supplier_sync_runs, public.supplier_products,
                public.supplier_price_history, public.supplier_links, public.supplier_price_changes
  to authenticated;
-- La clave secreta de Supabase tampoco escribe directo en estas tablas: solo a
-- través de las funciones (que además exigen la clave del servidor).
revoke all on public.supplier_sync_settings, public.supplier_sync_runs, public.supplier_products,
              public.supplier_price_history, public.supplier_links, public.supplier_price_changes
  from service_role;

alter table public.supplier_sync_settings  enable row level security;
alter table public.supplier_sync_runs      enable row level security;
alter table public.supplier_products       enable row level security;
alter table public.supplier_price_history  enable row level security;
alter table public.supplier_links          enable row level security;
alter table public.supplier_price_changes  enable row level security;

create policy "supplier_sync_settings: admins leen" on public.supplier_sync_settings
  for select to authenticated using ((select private.is_admin()));
create policy "supplier_sync_runs: admins leen" on public.supplier_sync_runs
  for select to authenticated using ((select private.is_admin()));
create policy "supplier_products: admins leen" on public.supplier_products
  for select to authenticated using ((select private.is_admin()));
create policy "supplier_price_history: admins leen" on public.supplier_price_history
  for select to authenticated using ((select private.is_admin()));
create policy "supplier_links: admins leen" on public.supplier_links
  for select to authenticated using ((select private.is_admin()));
create policy "supplier_price_changes: admins leen" on public.supplier_price_changes
  for select to authenticated using ((select private.is_admin()));

-- ---------------------------------------------------------------------
-- 4. Funciones internas
-- ---------------------------------------------------------------------
-- ¿La variante es una presentación de yerba?
create or replace function private.is_yerba_variant(p_variant_id bigint)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1
      from public.product_variants v
      join public.products p   on p.id = v.product_id
      join public.categories c on c.id = p.category_id
     where v.id = p_variant_id and c.slug = 'yerbas'
  );
$$;

-- Arma (o actualiza) la propuesta de cambio de las presentaciones vinculadas.
-- p_variant_id null = todas. Devuelve cuántas propuestas quedaron pendientes.
create or replace function private.supplier_build_changes(p_run_id bigint, p_variant_id bigint default null)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  r          record;
  v_mode     text;
  v_new      numeric;
  v_flags    text[];
  v_pending  public.supplier_price_changes%rowtype;
  v_count    integer := 0;
begin
  for r in
    select l.variant_id, sp.id as sp_id, sp.unit_price, sp.available, sp.missing_since,
           v.price as cur_price, c.cost as cur_cost
      from public.supplier_links l
      join public.supplier_products sp on sp.id = l.supplier_product_id
      join public.product_variants v   on v.id = l.variant_id
      left join public.variant_costs c on c.variant_id = l.variant_id
     where l.mode = 'sync'
       and (p_variant_id is null or l.variant_id = p_variant_id)
       and private.is_yerba_variant(l.variant_id)
  loop
    select * into v_pending
      from public.supplier_price_changes
     where variant_id = r.variant_id and status = 'pendiente';

    -- Desapareció o precio inválido: no se propone nada; la pendiente vieja deja de valer.
    if r.missing_since is not null or r.unit_price is null or r.unit_price <= 0 then
      if v_pending.id is not null then
        update public.supplier_price_changes
           set status = 'reemplazado',
               detail = case when r.missing_since is not null then 'El producto ya no aparece en el mayorista.'
                             else 'El mayorista publicó un precio inválido.' end
         where id = v_pending.id;
      end if;
      continue;
    end if;

    v_mode := case when r.cur_cost is not null and r.cur_price = private.yerba_price(r.cur_cost)
                   then 'formula' else 'manual' end;
    v_new  := case when v_mode = 'formula' then private.yerba_price(r.unit_price) end;

    -- Nada que cambiar.
    if r.cur_cost is not distinct from r.unit_price and (v_new is null or v_new = r.cur_price) then
      if v_pending.id is not null then
        update public.supplier_price_changes
           set status = 'reemplazado', detail = 'Ya no hace falta: el costo coincide con el del mayorista.'
         where id = v_pending.id;
      end if;
      continue;
    end if;

    v_flags := '{}';
    if r.cur_cost is null or r.cur_cost <= 0 then
      v_flags := array_append(v_flags, 'sin_costo_anterior');
    elsif abs(r.unit_price - r.cur_cost) / r.cur_cost > 0.25 then
      v_flags := array_append(v_flags, 'variacion_alta');
    end if;
    if not r.available then v_flags := array_append(v_flags, 'agotado'); end if;
    if v_mode = 'manual' then v_flags := array_append(v_flags, 'precio_manual'); end if;

    -- La misma propuesta ya está pendiente: se actualizan sus alertas, no se duplica.
    if v_pending.id is not null
       and v_pending.old_cost is not distinct from r.cur_cost
       and v_pending.old_price = r.cur_price
       and v_pending.new_cost = r.unit_price
       and v_pending.new_price is not distinct from v_new then
      update public.supplier_price_changes
         set flags = v_flags, run_id = coalesce(p_run_id, run_id)
       where id = v_pending.id;
      v_count := v_count + 1;
      continue;
    end if;

    if v_pending.id is not null then
      update public.supplier_price_changes
         set status = 'reemplazado', detail = 'Reemplazada por una consulta más nueva.'
       where id = v_pending.id;
    end if;

    insert into public.supplier_price_changes
      (run_id, variant_id, supplier_product_id, old_cost, new_cost, old_price, new_price, price_mode, flags)
    values
      (p_run_id, r.variant_id, r.sp_id, r.cur_cost, r.unit_price, r.cur_price, v_new, v_mode, v_flags);
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

-- Aplica UNA propuesta. Devuelve jsonb {id, result, detail}. La llama
-- supplier_apply_changes dentro de un bloque con su propia subtransacción.
create or replace function private.supplier_apply_one(p_id bigint, p_use_formula boolean, p_auto boolean)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  ch          public.supplier_price_changes%rowtype;
  v_link      public.supplier_links%rowtype;
  v_sp        public.supplier_products%rowtype;
  v_stale     text;
  v_cur_price numeric;
  v_cur_cost  numeric;
  v_new_price numeric;
begin
  select * into ch from public.supplier_price_changes where id = p_id for update;
  if not found then
    return jsonb_build_object('id', p_id, 'result', 'no_existe');
  end if;
  if ch.status <> 'pendiente' then
    return jsonb_build_object('id', p_id, 'result', 'omitido', 'detail', 'Ya estaba ' || ch.status || '.');
  end if;
  if not private.is_yerba_variant(ch.variant_id) then
    update public.supplier_price_changes set status = 'rechazado', detail = 'No es una presentación de yerba.' where id = p_id;
    return jsonb_build_object('id', p_id, 'result', 'rechazado', 'detail', 'No es una presentación de yerba.');
  end if;
  -- Aplicación automática: solo propuestas SIN ninguna alerta (precio manual incluido).
  if p_auto and cardinality(ch.flags) > 0 then
    return jsonb_build_object('id', p_id, 'result', 'omitido', 'detail', 'Tiene alertas: requiere aprobación manual.');
  end if;

  -- La vinculación tiene que seguir vigente, apuntar al MISMO producto del
  -- mayorista de la propuesta y no estar excluida; y ese producto tiene que
  -- seguir publicado con el mismo precio. Si no, la propuesta ya no vale.
  select * into v_link from public.supplier_links where variant_id = ch.variant_id for update;
  if not found then
    v_stale := 'Se quitó la vinculación.';
  elsif v_link.mode <> 'sync' then
    v_stale := 'La presentación se excluyó de la sincronización.';
  elsif ch.supplier_product_id is null or v_link.supplier_product_id is distinct from ch.supplier_product_id then
    v_stale := 'Cambió la vinculación.';
  else
    select * into v_sp from public.supplier_products where id = ch.supplier_product_id;
    if not found or v_sp.missing_since is not null then
      v_stale := 'El producto ya no aparece en el mayorista.';
    elsif v_sp.unit_price is distinct from ch.new_cost then
      v_stale := 'El precio del mayorista cambió después de la propuesta: volvé a consultar.';
    end if;
  end if;
  if v_stale is not null then
    update public.supplier_price_changes set status = 'reemplazado', detail = v_stale where id = p_id;
    return jsonb_build_object('id', p_id, 'result', 'reemplazado', 'detail', v_stale);
  end if;

  -- Bloquear la presentación y leer los valores actuales.
  select price into v_cur_price from public.product_variants where id = ch.variant_id for update;
  select cost into v_cur_cost from public.variant_costs where variant_id = ch.variant_id for update;

  if v_cur_cost is distinct from ch.old_cost or v_cur_price is distinct from ch.old_price then
    update public.supplier_price_changes
       set status = 'conflicto',
           detail = format('Cambió después de la consulta: costo %s → %s, precio %s → %s. No se tocó nada.',
                           coalesce(ch.old_cost::text, 'sin costo'), coalesce(v_cur_cost::text, 'sin costo'),
                           ch.old_price, v_cur_price),
           decided_at = now(), decided_by = (select auth.uid())
     where id = p_id;
    return jsonb_build_object('id', p_id, 'result', 'conflicto');
  end if;

  v_new_price := ch.new_price;
  if p_use_formula and ch.price_mode = 'manual' then
    v_new_price := private.yerba_price(ch.new_cost);
  end if;
  if ch.new_cost is null or ch.new_cost <= 0 or (v_new_price is not null and v_new_price <= 0) then
    update public.supplier_price_changes set status = 'rechazado', detail = 'Valor inválido.' where id = p_id;
    return jsonb_build_object('id', p_id, 'result', 'rechazado', 'detail', 'Valor inválido.');
  end if;

  insert into public.variant_costs (variant_id, cost) values (ch.variant_id, ch.new_cost)
  on conflict (variant_id) do update set cost = excluded.cost
    where public.variant_costs.cost is distinct from excluded.cost;
  if v_new_price is not null and v_new_price is distinct from v_cur_price then
    update public.product_variants set price = v_new_price where id = ch.variant_id;
  end if;

  update public.supplier_price_changes
     set status = 'aplicado', new_price = v_new_price, decided_at = now(),
         decided_by = (select auth.uid()), auto_applied = p_auto,
         detail = case when p_use_formula and ch.price_mode = 'manual'
                       then 'Precio manual reemplazado por el de la fórmula al aprobar.' else detail end
   where id = p_id;
  return jsonb_build_object('id', p_id, 'result', 'aplicado');
end;
$$;

-- Aplica varias, cada una aislada (una que falla no frena a las demás).
create or replace function private.supplier_apply_many(p_ids bigint[], p_formula_ids bigint[], p_auto boolean)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_id   bigint;
  v_out  jsonb := '[]'::jsonb;
begin
  foreach v_id in array coalesce(p_ids, '{}') loop
    begin
      v_out := v_out || private.supplier_apply_one(v_id, v_id = any(coalesce(p_formula_ids, '{}')), p_auto);
    exception when others then
      v_out := v_out || jsonb_build_object('id', v_id, 'result', 'error', 'detail', sqlerrm);
    end;
  end loop;
  return v_out;
end;
$$;

revoke all on function private.yerba_price(numeric)                         from public, anon, authenticated;
revoke all on function private.supplier_is_service()                        from public, anon, authenticated;
revoke all on function private.supplier_server_ok()                         from public, anon, authenticated;
revoke all on function private.supplier_require_server()                    from public, anon, authenticated;
revoke all on function private.is_yerba_variant(bigint)                     from public, anon, authenticated;
revoke all on function private.supplier_build_changes(bigint, bigint)       from public, anon, authenticated;
revoke all on function private.supplier_apply_one(bigint, boolean, boolean) from public, anon, authenticated;
revoke all on function private.supplier_apply_many(bigint[], bigint[], boolean) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 5. Funciones públicas (RPC). Todas verifican quién llama.
-- ---------------------------------------------------------------------
-- 5.1 Empezar una ejecución. Devuelve {run_id} o {skip: motivo}.
create or replace function public.supplier_sync_begin(p_trigger text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_settings public.supplier_sync_settings%rowtype;
  v_run      bigint;
  v_service  boolean := private.supplier_is_service();
begin
  -- Manual: un admin con su sesión, a través del servidor. Programada: el servidor.
  if not (v_service or private.is_admin()) then
    raise exception 'Solo administradores.' using errcode = '42501';
  end if;
  perform private.supplier_require_server();
  if p_trigger is null or p_trigger not in ('cron', 'manual') or (p_trigger = 'cron' and not v_service) then
    raise exception 'Origen inválido.' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('povmatero.supplier_sync'));

  -- Ejecuciones colgadas (más de 10 minutos): se cierran como error.
  update public.supplier_sync_runs
     set status = 'error', finished_at = now(), message = 'Se interrumpió (más de 10 minutos sin terminar).'
   where status = 'running' and started_at < now() - interval '10 minutes';

  if exists (select 1 from public.supplier_sync_runs where status = 'running') then
    return jsonb_build_object('skip', 'en_curso');
  end if;

  select * into v_settings from public.supplier_sync_settings where id;
  if p_trigger = 'cron' then
    if not coalesce(v_settings.auto_fetch, false) then
      return jsonb_build_object('skip', 'desactivada');
    end if;
    -- Una sola consulta programada exitosa por día (hora de Argentina).
    if exists (select 1 from public.supplier_sync_runs
                where trigger = 'cron' and status = 'ok'
                  and (started_at at time zone 'America/Argentina/Buenos_Aires')::date
                    = (now() at time zone 'America/Argentina/Buenos_Aires')::date) then
      return jsonb_build_object('skip', 'ya_corrio_hoy');
    end if;
  else
    -- Manual: como mucho una cada 2 minutos (cuida al mayorista).
    if exists (select 1 from public.supplier_sync_runs where started_at > now() - interval '2 minutes') then
      return jsonb_build_object('skip', 'muy_seguido');
    end if;
  end if;

  insert into public.supplier_sync_runs (trigger, started_by)
  values (p_trigger, case when v_service then null else (select auth.uid()) end)
  returning id into v_run;
  return jsonb_build_object('run_id', v_run);
end;
$$;

-- 5.2 Terminar con error (no cambia nada más).
create or replace function public.supplier_sync_fail(p_run_id bigint, p_message text, p_stats jsonb default '{}'::jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Solo el servidor (clave secreta de Supabase + clave del servidor).
  if not private.supplier_is_service() then
    raise exception 'Solo el servidor puede registrar consultas.' using errcode = '42501';
  end if;
  perform private.supplier_require_server();
  perform pg_advisory_xact_lock(hashtext('povmatero.supplier_sync'));
  update public.supplier_sync_runs
     set status = case when coalesce((p_stats ->> 'incompleto')::boolean, false) then 'incompleto' else 'error' end,
         finished_at = now(),
         message = left(coalesce(p_message, 'Error'), 500),
         declared_count = nullif(p_stats ->> 'declared', '')::integer,
         extracted_count = nullif(p_stats ->> 'extracted', '')::integer,
         pages = nullif(p_stats ->> 'pages', '')::integer,
         requests = nullif(p_stats ->> 'requests', '')::integer
   where id = p_run_id and status = 'running';
end;
$$;

-- 5.3 Terminar con el catálogo completo.
--   p_result = { declared, pages, requests, products: [ {id, sku, gtin, name, url,
--                grams, unit_price, raw_price, available, quantity_promo, kind} ] }
create or replace function public.supplier_sync_finish(p_run_id bigint, p_result jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_run       public.supplier_sync_runs%rowtype;
  v_products  jsonb := coalesce(p_result -> 'products', '[]'::jsonb);
  v_declared  integer := nullif(p_result ->> 'declared', '')::integer;
  v_count     integer;
  v_unique    integer;
  v_bad       integer;
  v_new       integer;
  v_changed   integer;
  v_missing   integer;
  v_pending   integer;
  v_applied   jsonb := '[]'::jsonb;
  v_alerts    jsonb;
  v_stats     jsonb;
  v_auto      boolean;
  v_ids       bigint[];
begin
  -- Recibir el catálogo es SOLO del servidor: el panel (aun con sesión de admin)
  -- no puede mandar precios del mayorista.
  if not private.supplier_is_service() then
    raise exception 'Solo el servidor puede registrar consultas.' using errcode = '42501';
  end if;
  perform private.supplier_require_server();
  perform pg_advisory_xact_lock(hashtext('povmatero.supplier_sync'));
  select * into v_run from public.supplier_sync_runs where id = p_run_id for update;
  if not found or v_run.status <> 'running' then
    raise exception 'La ejecución % no está en curso.', p_run_id using errcode = '22023';
  end if;

  -- Controles del catálogo (el servidor ya los hizo; la base los repite).
  if jsonb_typeof(v_products) <> 'array' then
    raise exception 'Formato inválido.' using errcode = '22023';
  end if;
  v_count := jsonb_array_length(v_products);
  select count(distinct (e ->> 'id')),
         count(*) filter (where coalesce(e ->> 'id', '') !~ '^[1-9][0-9]{0,17}$'
                             or coalesce(btrim(e ->> 'name'), '') = ''
                             or coalesce(e ->> 'url', '') !~ '^https://yerbasdelabuenamayorista\.com\.ar/'
                             or coalesce(e ->> 'kind', 'yerba') not in ('yerba', 'accesorio'))
    into v_unique, v_bad
    from jsonb_array_elements(v_products) e;

  if v_declared is null or v_declared <= 0 or v_count <> v_declared or v_unique <> v_count or v_bad > 0 then
    update public.supplier_sync_runs
       set status = 'incompleto', finished_at = now(), declared_count = v_declared, extracted_count = v_count,
           pages = nullif(p_result ->> 'pages', '')::integer, requests = nullif(p_result ->> 'requests', '')::integer,
           message = format('Catálogo incompleto o inválido: %s de %s productos (%s repetidos, %s con datos inválidos). No se cambió nada.',
                            v_count, coalesce(v_declared::text, '?'), v_count - v_unique, v_bad)
     where id = p_run_id;
    return jsonb_build_object('status', 'incompleto');
  end if;

  -- Foto del catálogo.
  drop table if exists pg_temp._sp, pg_temp._hist;
  create temporary table _sp on commit drop as
  select (e ->> 'id')::bigint                                       as id,
         nullif(left(btrim(e ->> 'sku'), 40), '')                   as sku,
         nullif(left(btrim(e ->> 'gtin'), 40), '')                  as gtin,
         left(btrim(e ->> 'name'), 300)                             as name,
         left(e ->> 'url', 500)                                     as url,
         case when (e ->> 'grams') ~ '^[1-9][0-9]{0,6}$' then (e ->> 'grams')::integer end as grams,
         case when (e ->> 'unit_price') ~ '^[0-9]{1,9}(\.[0-9]{1,2})?$' and (e ->> 'unit_price')::numeric > 0
              then (e ->> 'unit_price')::numeric(12, 2) end         as unit_price,
         left(coalesce(e ->> 'raw_price', e ->> 'unit_price'), 40)  as raw_price,
         coalesce((e ->> 'available')::boolean, false)              as available,
         nullif(left(btrim(e ->> 'quantity_promo'), 80), '')        as quantity_promo,
         coalesce(e ->> 'kind', 'yerba')                            as kind
    from jsonb_array_elements(v_products) e;

  select count(*) into v_new from pg_temp._sp s where not exists (select 1 from public.supplier_products p where p.id = s.id);
  select count(*) into v_changed from pg_temp._sp s join public.supplier_products p on p.id = s.id
   where p.unit_price is distinct from s.unit_price or p.available is distinct from s.available;

  -- Historial: productos nuevos, que reaparecen o con precio/disponibilidad distintos
  -- (se calcula con los valores anteriores y se guarda después de la foto).
  create temporary table _hist on commit drop as
  select s.id, s.unit_price, s.available
    from pg_temp._sp s
    left join public.supplier_products p on p.id = s.id
   where p.id is null or p.unit_price is distinct from s.unit_price or p.available is distinct from s.available
      or p.missing_since is not null;

  insert into public.supplier_products as p
    (id, sku, gtin, name, url, grams, unit_price, raw_price, available, quantity_promo, kind, last_seen_at, missing_since, last_run_id)
  select id, sku, gtin, name, url, grams, unit_price,
         case when unit_price is null then raw_price end, available, quantity_promo, kind, now(), null, p_run_id
    from pg_temp._sp
  on conflict (id) do update
    set sku = excluded.sku, gtin = excluded.gtin, name = excluded.name, url = excluded.url,
        grams = excluded.grams, unit_price = excluded.unit_price, raw_price = excluded.raw_price,
        available = excluded.available, quantity_promo = excluded.quantity_promo, kind = excluded.kind,
        last_seen_at = excluded.last_seen_at, missing_since = null, last_run_id = excluded.last_run_id;

  insert into public.supplier_price_history (supplier_product_id, run_id, unit_price, available)
  select id, p_run_id, unit_price, available from pg_temp._hist;

  update public.supplier_products p
     set missing_since = coalesce(p.missing_since, now())
   where p.missing_since is null and not exists (select 1 from pg_temp._sp s where s.id = p.id);
  get diagnostics v_missing = row_count;

  -- Propuestas.
  v_pending := private.supplier_build_changes(p_run_id, null);

  -- Aplicación automática (si está activada): solo las que no tienen NINGUNA
  -- alerta (variación > 25 %, agotado, sin costo anterior ni precio manual).
  select auto_apply into v_auto from public.supplier_sync_settings where id;
  if coalesce(v_auto, false) then
    select array_agg(id order by id) into v_ids
      from public.supplier_price_changes
     where status = 'pendiente' and run_id = p_run_id
       and cardinality(flags) = 0;
    v_applied := private.supplier_apply_many(coalesce(v_ids, '{}'), '{}', true);
  end if;

  -- Alertas de vinculaciones.
  select coalesce(jsonb_agg(jsonb_build_object('variant_id', l.variant_id, 'supplier_product_id', sp.id,
                                               'sku', sp.sku, 'name', sp.name,
                                               'tipo', case when sp.missing_since is not null then 'desaparecio' else 'precio_invalido' end,
                                               'reemplazo', (select r.id from public.supplier_products r
                                                              where sp.missing_since is not null and r.missing_since is null
                                                                and r.sku = sp.sku and r.id <> sp.id
                                                                and r.grams is not distinct from sp.grams limit 1))), '[]'::jsonb)
    into v_alerts
    from public.supplier_links l
    join public.supplier_products sp on sp.id = l.supplier_product_id
   where l.mode = 'sync' and (sp.missing_since is not null or sp.unit_price is null);

  v_stats := jsonb_build_object(
    'nuevos', v_new, 'cambios_mayorista', v_changed, 'desaparecidos', v_missing,
    'pendientes', (select count(*) from public.supplier_price_changes where status = 'pendiente'),
    'propuestas', v_pending,
    'aplicados_auto', (select count(*) from jsonb_array_elements(v_applied) a where a ->> 'result' = 'aplicado'),
    'conflictos_auto', (select count(*) from jsonb_array_elements(v_applied) a where a ->> 'result' = 'conflicto'),
    'alertas', v_alerts);

  update public.supplier_sync_runs
     set status = 'ok', finished_at = now(), declared_count = v_declared, extracted_count = v_count,
         pages = nullif(p_result ->> 'pages', '')::integer, requests = nullif(p_result ->> 'requests', '')::integer,
         message = null, stats = v_stats
   where id = p_run_id;
  return jsonb_build_object('status', 'ok', 'stats', v_stats);
end;
$$;

-- 5.4 Aprobar (aplicar). p_formula_ids: propuestas con precio manual en las
-- que el admin eligió usar el precio de la fórmula.
create or replace function public.supplier_apply_changes(p_ids bigint[], p_formula_ids bigint[] default '{}')
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not private.is_admin() then
    raise exception 'Solo administradores.' using errcode = '42501';
  end if;
  perform private.supplier_require_server();
  -- Un solo candado para todas las escrituras de esta sección.
  perform pg_advisory_xact_lock(hashtext('povmatero.supplier_sync'));
  if coalesce(array_length(p_ids, 1), 0) > 500 then
    raise exception 'Demasiados cambios de una vez.' using errcode = '22023';
  end if;
  return private.supplier_apply_many(p_ids, p_formula_ids, false);
end;
$$;

-- 5.5 Rechazar (descartar) propuestas pendientes.
create or replace function public.supplier_reject_changes(p_ids bigint[])
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_n integer;
begin
  if not private.is_admin() then
    raise exception 'Solo administradores.' using errcode = '42501';
  end if;
  perform private.supplier_require_server();
  -- Un solo candado para todas las escrituras de esta sección.
  perform pg_advisory_xact_lock(hashtext('povmatero.supplier_sync'));
  update public.supplier_price_changes
     set status = 'rechazado', decided_at = now(), decided_by = (select auth.uid())
   where id = any(coalesce(p_ids, '{}')) and status = 'pendiente';
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

-- 5.6 Revertir una actualización aplicada (solo si nadie cambió después).
create or replace function public.supplier_revert_change(p_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  ch          public.supplier_price_changes%rowtype;
  v_cur_price numeric;
  v_cur_cost  numeric;
begin
  if not private.is_admin() then
    raise exception 'Solo administradores.' using errcode = '42501';
  end if;
  perform private.supplier_require_server();
  -- Un solo candado para todas las escrituras de esta sección.
  perform pg_advisory_xact_lock(hashtext('povmatero.supplier_sync'));
  select * into ch from public.supplier_price_changes where id = p_id for update;
  if not found or ch.status <> 'aplicado' then
    return jsonb_build_object('result', 'omitido', 'detail', 'Solo se puede revertir una actualización aplicada.');
  end if;

  select price into v_cur_price from public.product_variants where id = ch.variant_id for update;
  select cost into v_cur_cost from public.variant_costs where variant_id = ch.variant_id for update;
  if v_cur_cost is distinct from ch.new_cost
     or (ch.new_price is not null and v_cur_price is distinct from ch.new_price)
     or (ch.new_price is null and v_cur_price is distinct from ch.old_price) then
    return jsonb_build_object('result', 'conflicto',
      'detail', format('Cambió después de la actualización (costo actual %s, precio actual %s). No se revirtió para no pisar ese cambio.',
                       coalesce(v_cur_cost::text, 'sin costo'), v_cur_price));
  end if;

  if ch.old_cost is null then
    delete from public.variant_costs where variant_id = ch.variant_id;
  else
    update public.variant_costs set cost = ch.old_cost where variant_id = ch.variant_id;
  end if;
  if ch.new_price is not null and ch.old_price is distinct from v_cur_price then
    update public.product_variants set price = ch.old_price where id = ch.variant_id;
  end if;
  update public.supplier_price_changes
     set status = 'revertido', reverted_at = now(), reverted_by = (select auth.uid())
   where id = p_id;
  -- Si había una propuesta pendiente armada sobre los valores revertidos, ya no vale.
  update public.supplier_price_changes
     set status = 'reemplazado', detail = 'Se revirtió una actualización anterior: volvé a consultar.'
   where variant_id = ch.variant_id and status = 'pendiente';
  return jsonb_build_object('result', 'revertido');
end;
$$;

-- 5.7 Vincular una presentación a un producto del mayorista (y proponer su cambio).
create or replace function public.supplier_link_variant(p_variant_id bigint, p_supplier_product_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_kind text;
begin
  if not private.is_admin() then
    raise exception 'Solo administradores.' using errcode = '42501';
  end if;
  perform private.supplier_require_server();
  -- Un solo candado para todas las escrituras de esta sección.
  perform pg_advisory_xact_lock(hashtext('povmatero.supplier_sync'));
  if not private.is_yerba_variant(p_variant_id) then
    raise exception 'Solo se pueden vincular presentaciones de yerba.' using errcode = '22023';
  end if;
  select kind into v_kind from public.supplier_products where id = p_supplier_product_id;
  if v_kind is null then
    raise exception 'Ese producto del mayorista no existe.' using errcode = '22023';
  end if;
  if v_kind <> 'yerba' then
    raise exception 'Ese producto del mayorista no es una yerba.' using errcode = '22023';
  end if;
  if exists (select 1 from public.supplier_links where supplier_product_id = p_supplier_product_id
                                                 and mode = 'sync' and variant_id <> p_variant_id) then
    raise exception 'Ese producto del mayorista ya está vinculado a otra presentación.';
  end if;

  insert into public.supplier_links (variant_id, supplier_product_id, mode, created_by, updated_by)
  values (p_variant_id, p_supplier_product_id, 'sync', (select auth.uid()), (select auth.uid()))
  on conflict (variant_id) do update
    set supplier_product_id = excluded.supplier_product_id, mode = 'sync', note = null,
        updated_at = now(), updated_by = excluded.updated_by;
  -- Las pendientes de otra vinculación ya no valen.
  update public.supplier_price_changes
     set status = 'reemplazado', detail = 'Cambió la vinculación.'
   where variant_id = p_variant_id and status = 'pendiente'
     and supplier_product_id is distinct from p_supplier_product_id;
  perform private.supplier_build_changes(null, p_variant_id);
  return jsonb_build_object('result', 'vinculado');
end;
$$;

-- 5.8 Excluir una presentación (precio manual, sin sincronización).
create or replace function public.supplier_exclude_variant(p_variant_id bigint, p_note text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not private.is_admin() then
    raise exception 'Solo administradores.' using errcode = '42501';
  end if;
  perform private.supplier_require_server();
  -- Un solo candado para todas las escrituras de esta sección.
  perform pg_advisory_xact_lock(hashtext('povmatero.supplier_sync'));
  if not private.is_yerba_variant(p_variant_id) then
    raise exception 'Solo presentaciones de yerba.' using errcode = '22023';
  end if;
  insert into public.supplier_links (variant_id, supplier_product_id, mode, note, created_by, updated_by)
  values (p_variant_id, null, 'manual', nullif(left(btrim(p_note), 200), ''), (select auth.uid()), (select auth.uid()))
  on conflict (variant_id) do update
    set supplier_product_id = null, mode = 'manual', note = excluded.note,
        updated_at = now(), updated_by = excluded.updated_by;
  update public.supplier_price_changes
     set status = 'reemplazado', detail = 'La presentación se excluyó de la sincronización.'
   where variant_id = p_variant_id and status = 'pendiente';
end;
$$;

-- 5.9 Quitar la vinculación o la exclusión (vuelve a «sin vincular»).
create or replace function public.supplier_unlink_variant(p_variant_id bigint)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not private.is_admin() then
    raise exception 'Solo administradores.' using errcode = '42501';
  end if;
  perform private.supplier_require_server();
  -- Un solo candado para todas las escrituras de esta sección.
  perform pg_advisory_xact_lock(hashtext('povmatero.supplier_sync'));
  delete from public.supplier_links where variant_id = p_variant_id;
  update public.supplier_price_changes
     set status = 'reemplazado', detail = 'Se quitó la vinculación.'
   where variant_id = p_variant_id and status = 'pendiente';
end;
$$;

-- 5.10 Marcar un producto del mayorista como «no lo vendemos».
create or replace function public.supplier_set_product_ignored(p_id bigint, p_ignored boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not private.is_admin() then
    raise exception 'Solo administradores.' using errcode = '42501';
  end if;
  perform private.supplier_require_server();
  -- Un solo candado para todas las escrituras de esta sección.
  perform pg_advisory_xact_lock(hashtext('povmatero.supplier_sync'));
  if p_ignored and exists (select 1 from public.supplier_links where supplier_product_id = p_id and mode = 'sync') then
    raise exception 'Está vinculado: quitá la vinculación primero.' using errcode = '22023';
  end if;
  update public.supplier_products set ignored = coalesce(p_ignored, false) where id = p_id;
end;
$$;

-- 5.11 Configuración.
create or replace function public.supplier_update_settings(p_auto_fetch boolean, p_auto_apply boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not private.is_admin() then
    raise exception 'Solo administradores.' using errcode = '42501';
  end if;
  perform private.supplier_require_server();
  -- Un solo candado para todas las escrituras de esta sección.
  perform pg_advisory_xact_lock(hashtext('povmatero.supplier_sync'));
  update public.supplier_sync_settings
     set auto_fetch = coalesce(p_auto_fetch, auto_fetch),
         auto_apply = coalesce(p_auto_apply, auto_apply),
         updated_at = now(), updated_by = (select auth.uid())
   where id;
end;
$$;

-- Permisos de las RPC: nada para anon. Todas exigen además la clave del servidor.
--   * supplier_sync_finish / _fail (recibir el catálogo): SOLO service_role.
--   * supplier_sync_begin: service_role (tarea diaria) o admin (consulta manual).
--   * El resto: authenticated (la función verifica admin).
revoke all on function public.supplier_sync_begin(text)                      from public, anon, authenticated;
revoke all on function public.supplier_sync_fail(bigint, text, jsonb)        from public, anon, authenticated;
revoke all on function public.supplier_sync_finish(bigint, jsonb)            from public, anon, authenticated;
revoke all on function public.supplier_apply_changes(bigint[], bigint[])     from public, anon, authenticated;
revoke all on function public.supplier_reject_changes(bigint[])              from public, anon, authenticated;
revoke all on function public.supplier_revert_change(bigint)                 from public, anon, authenticated;
revoke all on function public.supplier_link_variant(bigint, bigint)          from public, anon, authenticated;
revoke all on function public.supplier_exclude_variant(bigint, text)         from public, anon, authenticated;
revoke all on function public.supplier_unlink_variant(bigint)                from public, anon, authenticated;
revoke all on function public.supplier_set_product_ignored(bigint, boolean)  from public, anon, authenticated;
revoke all on function public.supplier_update_settings(boolean, boolean)     from public, anon, authenticated;

grant execute on function public.supplier_sync_begin(text)                   to authenticated, service_role;
grant execute on function public.supplier_sync_fail(bigint, text, jsonb)     to service_role;
grant execute on function public.supplier_sync_finish(bigint, jsonb)         to service_role;
grant execute on function public.supplier_apply_changes(bigint[], bigint[])  to authenticated;
grant execute on function public.supplier_reject_changes(bigint[])           to authenticated;
grant execute on function public.supplier_revert_change(bigint)              to authenticated;
grant execute on function public.supplier_link_variant(bigint, bigint)       to authenticated;
grant execute on function public.supplier_exclude_variant(bigint, text)      to authenticated;
grant execute on function public.supplier_unlink_variant(bigint)             to authenticated;
grant execute on function public.supplier_set_product_ignored(bigint, boolean) to authenticated;
grant execute on function public.supplier_update_settings(boolean, boolean)  to authenticated;

commit;
