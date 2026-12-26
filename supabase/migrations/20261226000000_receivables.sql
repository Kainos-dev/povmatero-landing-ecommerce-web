-- =====================================================================
-- Cuentas corrientes: deudas (de pedidos y manuales), cobros parciales y
-- totales, y la API privada que lee Patrimonik (ver POVMATERO.md, contrato v1).
--
-- Reglas:
--   * NADA es retroactivo ni automático: una deuda nace solo cuando un admin
--     marca un pedido como «Pagado», «Pagó una parte» o «Queda fiado», o carga
--     una deuda manual. Esta migración no crea ni una sola fila.
--   * El estado de pago se DERIVA de los cobros vigentes (no es un campo).
--   * Registrar o anular cobros nunca toca el estado de entrega ni el stock.
--   * Del pedido a la deuda sí se propaga: el total (mientras no esté saldada),
--     la cancelación (deja de listarse) y la vinculación a una cuenta.
--   * Un pedido de yerbas con pago o deuda anotados («Pagado», parcial o fiado)
--     NO vence: su reserva de stock se sostiene hasta que se marque «Listo» o se
--     cancele A MANO. La cancelación automática solo alcanza a pedidos sin
--     ninguna marca. Si la marca se quita (error), la reserva vuelve a vencer,
--     con al menos 12 h de margen.
--   * Nunca se borra nada: cobros anulados y deudas eliminadas quedan guardados.
--   * Deudores con identificador propio. Las cuentas de clientes se identifican
--     por su usuario; dos personas con el mismo nombre NUNCA se unen solas y se
--     muestran como «Nombre #id».
--
-- Seguridad: tablas con RLS y sin políticas (nadie las lee ni escribe directo).
-- Todo pasa por funciones SECURITY DEFINER que aceptan:
--   * service_role (clave secreta, solo en /api/cuentas-corrientes) → cobros
--     con source = 'patrimonik';
--   * un admin con sesión (panel) → source = 'povmatero'.
--
-- Idempotente (se puede volver a correr). Requiere hasta 20261117 aplicadas.
-- Rollback: supabase/rollbacks/20261226_revertir_cuentas_corrientes.sql
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 1. Tablas
-- ---------------------------------------------------------------------
create table if not exists public.receivable_debtors (
  id           bigint generated always as identity primary key,
  name         text not null check (char_length(name) between 1 and 170),
  customer_id  uuid unique references auth.users (id) on delete set null,
  created_at   timestamptz not null default now()
);

create table if not exists public.receivables (
  id            bigint generated always as identity primary key,
  kind          text not null check (kind in ('order', 'manual')),
  order_id      bigint unique references public.orders (id) on delete restrict,
  debtor_id     bigint not null references public.receivable_debtors (id) on delete restrict,
  debtor_name   text not null,
  customer_id   uuid references auth.users (id) on delete set null,
  concept       text not null check (char_length(concept) between 1 and 160),
  currency      text not null check (currency in ('ARS', 'USD')),
  amount_cents  bigint not null check (amount_cents between 1 and 1000000000000),
  issued_on     date not null,
  due_on        date,
  note          text not null default '' check (char_length(note) <= 1000),
  cancelled_at  timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  created_by    uuid,
  constraint receivables_order_kind check ((kind = 'order') = (order_id is not null))
);
create index if not exists receivables_debtor_idx on public.receivables (debtor_id);

create table if not exists public.receivable_payments (
  id               bigint generated always as identity primary key,
  receivable_id    bigint not null references public.receivables (id) on delete restrict,
  amount_cents     bigint not null check (amount_cents > 0),
  paid_on          date not null,
  note             text not null default '' check (char_length(note) <= 300),
  source           text not null check (source in ('povmatero', 'patrimonik')),
  voided_at        timestamptz,
  voided_source    text check (voided_source in ('povmatero', 'patrimonik')),
  voided_by        uuid,
  idempotency_key  uuid unique,
  created_at       timestamptz not null default now(),
  created_by       uuid
);
create index if not exists receivable_payments_receivable_idx on public.receivable_payments (receivable_id);

-- Claves de idempotencia de TODAS las escrituras (crear, cobrar, anular, eliminar).
create table if not exists private.receivable_requests (
  key         uuid primary key,
  action      text not null,
  payload     jsonb not null,
  result      jsonb not null,
  created_at  timestamptz not null default now()
);

alter table public.receivable_debtors    enable row level security;
alter table public.receivables           enable row level security;
alter table public.receivable_payments   enable row level security;
alter table private.receivable_requests  enable row level security;
revoke all on public.receivable_debtors, public.receivables, public.receivable_payments from public, anon, authenticated, service_role;
revoke all on private.receivable_requests from public, anon, authenticated, service_role;

-- Reserva sostenida: con reservation_held_at, un «pendiente» no vence. Se usa un
-- vencimiento lejano (no «infinity», que el navegador no sabe leer) para que
-- todo lo que ya mira expires_at (stock reservado, tarea automática, contadores,
-- edición) siga la misma regla sin cambios.
alter table public.orders
  add column if not exists reservation_held_at  timestamptz,
  add column if not exists reservation_original timestamptz;

create or replace function private.receivable_keep_reservation()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.kind = 'yerbas' and new.status = 'pendiente' and new.reservation_held_at is not null then
    new.expires_at := timestamptz '2999-12-31 00:00:00+00';
  end if;
  return new;
end;
$$;

drop trigger if exists orders_receivable_keep_reservation on public.orders;
create trigger orders_receivable_keep_reservation
  before update on public.orders
  for each row execute function private.receivable_keep_reservation();

-- ---------------------------------------------------------------------
-- 2. Ayudas internas
-- ---------------------------------------------------------------------
create or replace function private.receivable_fail(p_code text, p_message text)
returns void language plpgsql set search_path = '' as $$
begin
  raise exception '%', p_message using errcode = 'P0001', hint = p_code;
end;
$$;

-- Quién llama: 'patrimonik' (servidor) o 'povmatero' (admin del panel).
create or replace function private.receivable_actor()
returns text language plpgsql stable security definer set search_path = '' as $$
begin
  if coalesce(auth.jwt() ->> 'role', '') = 'service_role' then return 'patrimonik'; end if;
  if private.is_admin() then return 'povmatero'; end if;
  raise exception 'Solo los administradores pueden ver o cambiar las cuentas corrientes.' using errcode = '42501';
end;
$$;

create or replace function private.receivable_admin_only()
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_admin() then
    raise exception 'Solo los administradores pueden hacer esta operación.' using errcode = '42501';
  end if;
end;
$$;

create or replace function private.receivable_today()
returns date language sql stable set search_path = '' as $$
  select (now() at time zone 'America/Argentina/Buenos_Aires')::date
$$;

create or replace function private.receivable_clean(p text, p_max integer)
returns text language sql immutable set search_path = '' as $$
  select btrim(left(btrim(regexp_replace(coalesce(p, ''), '[[:space:][:cntrl:]]+', ' ', 'g')), p_max))
$$;

-- Igual que debtorKey() de Patrimonik: sin acentos ni mayúsculas (no depende del locale).
create or replace function private.receivable_name_key(p text)
returns text language sql immutable set search_path = '' as $$
  select translate(private.receivable_clean(p, 170),
    'ABCDEFGHIJKLMNOPQRSTUVWXYZáàäâãåéèëêíìïîóòöôõúùüûñçýÁÀÄÂÃÅÉÈËÊÍÌÏÎÓÒÖÔÕÚÙÜÛÑÇÝ',
    'abcdefghijklmnopqrstuvwxyzaaaaaaeeeeiiiiooooouuuuncyaaaaaaeeeeiiiiooooouuuuncy')
$$;

create index if not exists receivable_debtors_name_idx on public.receivable_debtors (private.receivable_name_key(name));

-- ¿La deuda se lista? No las eliminadas ni las de pedidos cancelados (o con la reserva vencida).
create or replace function private.receivable_live(p_order bigint, p_cancelled timestamptz)
returns boolean language sql stable security definer set search_path = '' as $$
  select p_cancelled is null and (p_order is null or not exists (
    select 1 from public.orders o
     where o.id = p_order
       and (o.status = 'cancelado' or (o.kind = 'yerbas' and o.status = 'pendiente' and o.expires_at <= now()))))
$$;

create or replace function private.receivable_paid(p_id bigint)
returns bigint language sql stable security definer set search_path = '' as $$
  select coalesce(sum(amount_cents), 0)::bigint from public.receivable_payments
   where receivable_id = p_id and voided_at is null
$$;

-- Nombre que se muestra: con «#id» si otra persona anotada se llama igual.
create or replace function private.receivable_label(p_debtor bigint)
returns text language sql stable security definer set search_path = '' as $$
  select d.name || case when exists (
      select 1 from public.receivable_debtors x
       where x.id <> d.id and private.receivable_name_key(x.name) = private.receivable_name_key(d.name))
    then ' #' || d.id else '' end
    from public.receivable_debtors d where d.id = p_debtor
$$;

-- A quién se le anota la deuda. Nunca une personas solo por el nombre:
--   p_debtor_id  elección explícita;
--   p_customer   la cuenta del cliente (identificador estable);
--   p_new        persona nueva aunque haya otra con el mismo nombre;
--   «Nombre #id» referencia explícita (la que muestra la lista);
--   nombre solo  crea la persona; si ese nombre ya existe, se rechaza y se pide elegir.
create or replace function private.receivable_resolve_debtor(p_name text, p_debtor_id bigint, p_customer uuid, p_new boolean)
returns bigint language plpgsql security definer set search_path = '' as $$
declare
  v_name  text := private.receivable_clean(p_name, 170);
  v_ref   text[];
  v_id    bigint;
  v_cust  uuid;
  v_same  bigint[];
begin
  if p_debtor_id is not null then
    select d.customer_id into v_cust from public.receivable_debtors d where d.id = p_debtor_id for update;
    if not found then perform private.receivable_fail('deudor_no_existe', 'Esa persona ya no existe. Actualizá la página.'); end if;
    if p_customer is not null and v_cust is not null and v_cust <> p_customer then
      perform private.receivable_fail('deudor_distinto', 'Esa cuenta corriente es de otro cliente registrado.');
    end if;
    if p_customer is not null and v_cust is null
       and not exists (select 1 from public.receivable_debtors d where d.customer_id = p_customer) then
      update public.receivable_debtors set customer_id = p_customer where id = p_debtor_id;
    end if;
    return p_debtor_id;
  end if;

  if p_customer is not null then
    perform pg_advisory_xact_lock(hashtextextended('povmatero:debtor:' || p_customer::text, 0));
    select d.id into v_id from public.receivable_debtors d where d.customer_id = p_customer;
    if v_id is null then
      insert into public.receivable_debtors (name, customer_id)
      values (coalesce(nullif(v_name, ''), 'Cliente sin nombre'), p_customer) returning id into v_id;
    end if;
    return v_id;
  end if;

  v_ref := regexp_match(v_name, '^(.*[^ ]) ?#([0-9]{1,15})$');
  if v_ref is not null then
    select d.id into v_id from public.receivable_debtors d
     where d.id = v_ref[2]::bigint and private.receivable_name_key(d.name) = private.receivable_name_key(v_ref[1]);
    if v_id is null then
      perform private.receivable_fail('deudor_no_existe', format('No hay nadie anotado como «%s». Revisá el nombre.', v_name));
    end if;
    return v_id;
  end if;

  if v_name = '' then perform private.receivable_fail('datos_invalidos', 'Indicá el nombre del deudor.'); end if;
  perform pg_advisory_xact_lock(hashtextextended('povmatero:debtor-name:' || private.receivable_name_key(v_name), 0));
  if not coalesce(p_new, false) then
    select array_agg(d.id order by d.id) into v_same
      from public.receivable_debtors d
     where private.receivable_name_key(d.name) = private.receivable_name_key(v_name);
    if v_same is not null then
      perform private.receivable_fail('deudor_repetido', format(
        'Ya hay alguien anotado como «%s». Si es la misma persona, escribí «%s #%s»; si es otra, agregá un dato que la distinga.',
        v_name, v_name, array_to_string(v_same, '» o «' || v_name || ' #')));
    end if;
  end if;
  insert into public.receivable_debtors (name) values (v_name) returning id into v_id;
  return v_id;
end;
$$;

-- «o-<pedido>» / «m-<deuda>» → la deuda, bloqueada hasta el final de la transacción.
create or replace function private.receivable_lock(p_debt text)
returns public.receivables language plpgsql security definer set search_path = '' as $$
declare
  r public.receivables;
begin
  if p_debt ~ '^o-[0-9]{1,15}$' then
    select * into r from public.receivables x where x.order_id = substr(p_debt, 3)::bigint for update;
  elsif p_debt ~ '^m-[0-9]{1,15}$' then
    select * into r from public.receivables x where x.id = substr(p_debt, 3)::bigint and x.kind = 'manual' for update;
  end if;
  if r.id is null then perform private.receivable_fail('no_encontrada', 'Esa deuda no existe.'); end if;
  return r;
end;
$$;

-- Devuelve el resultado anterior si la clave ya se aplicó; null si es nueva.
create or replace function private.receivable_replay(p_key uuid, p_action text, p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  q private.receivable_requests;
begin
  if p_key is null then perform private.receivable_fail('datos_invalidos', 'Falta la clave de la operación.'); end if;
  perform pg_advisory_xact_lock(hashtextextended('povmatero:receivable:' || p_key::text, 0));
  select * into q from private.receivable_requests x where x.key = p_key;
  if not found then return null; end if;
  if q.action <> p_action or q.payload <> p_payload then
    perform private.receivable_fail('clave_reutilizada', 'Esa operación ya se usó con otros datos. Actualizá la página.');
  end if;
  return q.result;
end;
$$;

create or replace function private.receivable_remember(p_key uuid, p_action text, p_payload jsonb, p_result jsonb)
returns jsonb language sql security definer set search_path = '' as $$
  insert into private.receivable_requests (key, action, payload, result) values (p_key, p_action, p_payload, p_result)
  returning result
$$;

create or replace function private.receivable_json(r public.receivables)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', case r.kind when 'order' then 'o-' || r.order_id else 'm-' || r.id end,
    'kind', r.kind,
    'debtor', private.receivable_label(r.debtor_id),
    'debtorId', r.debtor_id::text,
    'concept', r.concept,
    'currency', r.currency,
    'amount', r.amount_cents,
    'date', r.issued_on,
    'due', r.due_on,
    'note', r.note,
    'order', (select jsonb_build_object('id', o.id::text, 'code', coalesce(o.public_code, '#' || o.id))
                from public.orders o where o.id = r.order_id),
    'orderTotal', (select round(o.total * 100)::bigint from public.orders o where o.id = r.order_id),
    'active', private.receivable_live(r.order_id, r.cancelled_at),
    'payments', coalesce((
      select jsonb_agg(jsonb_build_object('id', 'p' || p.id, 'amount', p.amount_cents, 'date', p.paid_on,
                                          'note', p.note, 'source', p.source, 'voided', p.voided_at is not null)
                       order by p.paid_on, p.id)
        from public.receivable_payments p where p.receivable_id = r.id), '[]'::jsonb))
$$;

create or replace function private.receivable_add_payment(p_id bigint, p_amount bigint, p_date date, p_note text, p_source text, p_key uuid)
returns bigint language plpgsql security definer set search_path = '' as $$
declare
  v_pending bigint;
  v_id      bigint;
begin
  if p_amount is null or p_amount <= 0 then
    perform private.receivable_fail('importe_invalido', 'El importe tiene que ser mayor que cero.');
  end if;
  if p_date is null then perform private.receivable_fail('datos_invalidos', 'Indicá la fecha del cobro.'); end if;
  if p_date > private.receivable_today() then
    perform private.receivable_fail('fecha_futura', 'La fecha de un cobro no puede ser futura.');
  end if;
  select greatest(r.amount_cents - private.receivable_paid(r.id), 0) into v_pending
    from public.receivables r where r.id = p_id;
  if p_amount > v_pending then
    perform private.receivable_fail('excede_saldo', format('El cobro supera el saldo pendiente (%s).',
      replace(to_char(v_pending / 100.0, 'FM999999999990.00'), '.', ',')));
  end if;
  insert into public.receivable_payments (receivable_id, amount_cents, paid_on, note, source, idempotency_key, created_by)
  values (p_id, p_amount, p_date, private.receivable_clean(p_note, 300), p_source, p_key, auth.uid())
  returning id into v_id;
  return v_id;
end;
$$;

-- ---------------------------------------------------------------------
-- 3. Funciones compartidas (panel y API)
-- ---------------------------------------------------------------------
create or replace function public.receivable_list(p_estado text default 'abiertas', p_limit integer default 50, p_order_id bigint default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_actor text := private.receivable_actor();
  v_limit integer;
  v_debts jsonb;
begin
  -- Un pedido puntual (panel): también si está cancelado, para ver y anular sus cobros.
  if p_order_id is not null then
    select coalesce(jsonb_agg(private.receivable_json(r)), '[]'::jsonb) into v_debts
      from public.receivables r where r.order_id = p_order_id;
  else
    if p_estado is distinct from 'abiertas' and p_estado is distinct from 'saldadas' then
      perform private.receivable_fail('datos_invalidos', 'El estado tiene que ser «abiertas» o «saldadas».');
    end if;
    v_limit := greatest(1, least(coalesce(p_limit, 50), case when v_actor = 'povmatero' then 1000 else 200 end));
    with base as (
      select r as row, r.id, r.issued_on, r.due_on,
             r.amount_cents - private.receivable_paid(r.id) as pending,
             (select max(p.created_at) from public.receivable_payments p where p.receivable_id = r.id and p.voided_at is null) as last_paid
        from public.receivables r
       where private.receivable_live(r.order_id, r.cancelled_at)
    ), picked as (
      select b.row, row_number() over (order by
               case when p_estado = 'saldadas' then b.last_paid end desc nulls last,
               b.due_on asc nulls last, b.issued_on, b.id) as n
        from base b
       where (p_estado = 'abiertas' and b.pending > 0) or (p_estado = 'saldadas' and b.pending <= 0)
    )
    select coalesce(jsonb_agg(private.receivable_json(k.row) order by k.n), '[]'::jsonb) into v_debts
      from picked k where k.n <= v_limit;
  end if;
  return jsonb_build_object('version', 1,
    'updatedAt', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'debts', v_debts);
end;
$$;

create or replace function public.receivable_create(
  p_debtor text, p_concept text, p_amount bigint, p_currency text, p_date date, p_due date default null,
  p_key uuid default null, p_note text default '', p_debtor_id bigint default null, p_new_debtor boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_concept text := private.receivable_clean(p_concept, 160);
  v_note    text := private.receivable_clean(p_note, 1000);
  v_payload jsonb;
  v_prev    jsonb;
  v_debtor  bigint;
  v_id      bigint;
begin
  perform private.receivable_actor();
  v_payload := jsonb_build_array(p_debtor, p_concept, p_amount, p_currency, p_date, p_due, p_note, p_debtor_id, p_new_debtor);
  v_prev := private.receivable_replay(p_key, 'crear', v_payload);
  if v_prev is not null then return v_prev; end if;

  if v_concept = '' then perform private.receivable_fail('datos_invalidos', 'Completá el concepto.'); end if;
  if p_amount is null or p_amount <= 0 or p_amount > 1000000000000 then
    perform private.receivable_fail('importe_invalido', 'El importe tiene que ser mayor que cero.');
  end if;
  if p_currency is null or p_currency not in ('ARS', 'USD') then perform private.receivable_fail('datos_invalidos', 'Elegí la moneda.'); end if;
  if p_date is null then perform private.receivable_fail('datos_invalidos', 'Indicá la fecha.'); end if;
  if p_due < p_date then perform private.receivable_fail('datos_invalidos', 'El vencimiento no puede ser anterior a la fecha.'); end if;

  v_debtor := private.receivable_resolve_debtor(p_debtor, p_debtor_id, null, p_new_debtor);
  insert into public.receivables (kind, debtor_id, debtor_name, customer_id, concept, currency, amount_cents, issued_on, due_on, note, created_by)
  select 'manual', d.id, d.name, d.customer_id, v_concept, p_currency, p_amount, p_date, p_due, v_note, auth.uid()
    from public.receivable_debtors d where d.id = v_debtor
  returning id into v_id;
  return private.receivable_remember(p_key, 'crear', v_payload, jsonb_build_object('ok', true, 'id', 'm-' || v_id));
end;
$$;

create or replace function public.receivable_pay(p_debt text, p_amount bigint, p_date date, p_note text default '', p_key uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_actor   text := private.receivable_actor();
  v_payload jsonb;
  v_prev    jsonb;
  r         public.receivables;
  v_pay     bigint;
begin
  v_payload := jsonb_build_array(p_debt, p_amount, p_date, p_note);
  v_prev := private.receivable_replay(p_key, 'pagar', v_payload);
  if v_prev is not null then return v_prev; end if;
  r := private.receivable_lock(p_debt);
  if not private.receivable_live(r.order_id, r.cancelled_at) then
    perform private.receivable_fail('deuda_cancelada', 'Esa deuda está cancelada: no admite cobros.');
  end if;
  v_pay := private.receivable_add_payment(r.id, p_amount, p_date, p_note, v_actor, p_key);
  return private.receivable_remember(p_key, 'pagar', v_payload, jsonb_build_object('ok', true, 'id', 'p' || v_pay));
end;
$$;

-- Anular no borra: el cobro queda en el historial. También en deudas canceladas (devoluciones).
create or replace function public.receivable_void_payment(p_debt text, p_payment text, p_key uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_actor   text := private.receivable_actor();
  v_payload jsonb;
  v_prev    jsonb;
  r         public.receivables;
  v_pay     public.receivable_payments;
begin
  v_payload := jsonb_build_array(p_debt, p_payment);
  v_prev := private.receivable_replay(p_key, 'anular-pago', v_payload);
  if v_prev is not null then return v_prev; end if;
  r := private.receivable_lock(p_debt);
  if p_payment ~ '^p[0-9]{1,15}$' then
    select * into v_pay from public.receivable_payments p where p.id = substr(p_payment, 2)::bigint and p.receivable_id = r.id;
  end if;
  if v_pay.id is null then perform private.receivable_fail('no_encontrada', 'Ese cobro no existe.'); end if;
  if v_pay.voided_at is null then
    update public.receivable_payments set voided_at = now(), voided_source = v_actor, voided_by = auth.uid() where id = v_pay.id;
    -- Si volvió a quedar saldo, el importe acompaña al total actual del pedido.
    update public.receivables x set amount_cents = round(o.total * 100)::bigint, updated_at = now()
      from public.orders o
     where x.id = r.id and o.id = x.order_id and o.total > 0
       and private.receivable_paid(x.id) < x.amount_cents;
  end if;
  return private.receivable_remember(p_key, 'anular-pago', v_payload, jsonb_build_object('ok', true));
end;
$$;

create or replace function public.receivable_delete(p_debt text, p_key uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_payload jsonb;
  v_prev    jsonb;
  r         public.receivables;
begin
  perform private.receivable_actor();
  v_payload := jsonb_build_array(p_debt);
  v_prev := private.receivable_replay(p_key, 'eliminar', v_payload);
  if v_prev is not null then return v_prev; end if;
  r := private.receivable_lock(p_debt);
  if r.kind <> 'manual' then
    perform private.receivable_fail('no_manual', 'Las deudas de pedidos se administran desde el pedido en Povmatero.');
  end if;
  if exists (select 1 from public.receivable_payments p where p.receivable_id = r.id) then
    perform private.receivable_fail('tiene_cobros', 'Tiene cobros en su historial (aunque estén anulados): no se puede eliminar.');
  end if;
  update public.receivables set cancelled_at = coalesce(cancelled_at, now()), updated_at = now() where id = r.id;
  return private.receivable_remember(p_key, 'eliminar', v_payload, jsonb_build_object('ok', true));
end;
$$;

-- Todas las personas anotadas (también saldadas o sin deudas vigentes), con su
-- identificador estable. Paginado por id: p_after = «nextAfter» anterior.
create or replace function public.receivable_debtors(
  p_query text default null, p_id bigint default null, p_after bigint default 0, p_limit integer default 100)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_actor text := private.receivable_actor();
  v_limit integer;
  v_q     text := private.receivable_name_key(p_query);
  v_list  jsonb;
  v_last  bigint;
  v_more  boolean;
begin
  v_limit := greatest(1, least(coalesce(p_limit, 100), case when v_actor = 'povmatero' then 5000 else 200 end));
  with found as (
    select d.*, row_number() over (order by d.id) as n
      from public.receivable_debtors d
     where d.id > coalesce(p_after, 0) and (p_id is null or d.id = p_id)
       and (v_q = '' or position(v_q in private.receivable_name_key(d.name)) > 0)
     order by d.id limit v_limit + 1
  ), shown as (
    select f.*,
      (select jsonb_build_object(
                'open', count(*) filter (where r.amount_cents > private.receivable_paid(r.id)),
                'ARS', coalesce(sum(greatest(r.amount_cents - private.receivable_paid(r.id), 0)) filter (where r.currency = 'ARS'), 0),
                'USD', coalesce(sum(greatest(r.amount_cents - private.receivable_paid(r.id), 0)) filter (where r.currency = 'USD'), 0))
         from public.receivables r where r.debtor_id = f.id and private.receivable_live(r.order_id, r.cancelled_at)) as sums
      from found f where f.n <= v_limit
  )
  select coalesce(jsonb_agg(
           jsonb_build_object('id', s.id::text, 'name', s.name, 'label', private.receivable_label(s.id),
             'registered', s.customer_id is not null, 'openDebts', s.sums -> 'open',
             'pending', jsonb_build_object('ARS', s.sums -> 'ARS', 'USD', s.sums -> 'USD'))
           -- La cuenta y el email solo los ve el panel.
           || case when v_actor = 'povmatero' then jsonb_build_object('customerId', s.customer_id,
                'email', (select u.email from auth.users u where u.id = s.customer_id)) else '{}'::jsonb end
           order by s.id), '[]'::jsonb),
         max(s.id), (select count(*) from found) > v_limit
    into v_list, v_last, v_more from shown s;
  return jsonb_build_object('version', 1,
    'updatedAt', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'debtors', v_list, 'nextAfter', case when v_more then v_last::text end);
end;
$$;

-- ---------------------------------------------------------------------
-- 4. Solo panel (administradores)
-- ---------------------------------------------------------------------
-- p_mode: 'pagado' (cobra todo el saldo) | 'parcial' (p_amount cobrado) | 'fiado'.
-- No cambia el estado del pedido ni el stock.
create or replace function public.receivable_order_payment(
  p_order_id bigint, p_mode text, p_key uuid, p_amount bigint default null, p_date date default null,
  p_note text default '', p_due date default null, p_debtor_id bigint default null, p_new_debtor boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_payload jsonb;
  v_prev    jsonb;
  o         public.orders;
  r         public.receivables;
  v_total   bigint;
  v_name    text;
  v_debtor  bigint;
  v_pending bigint;
  v_date    date := coalesce(p_date, private.receivable_today());
begin
  perform private.receivable_admin_only();
  v_payload := jsonb_build_array(p_order_id, p_mode, p_amount, p_date, p_note, p_due, p_debtor_id, p_new_debtor);
  v_prev := private.receivable_replay(p_key, 'pedido', v_payload);
  if v_prev is not null then return v_prev; end if;

  if p_mode is null or p_mode not in ('pagado', 'parcial', 'fiado') then
    perform private.receivable_fail('datos_invalidos', 'Elegí cómo quedó el pago.');
  end if;
  select * into o from public.orders x where x.id = p_order_id for update;
  if not found then perform private.receivable_fail('no_encontrada', 'No existe ese pedido.'); end if;
  if not private.receivable_live(o.id, null) then
    perform private.receivable_fail('deuda_cancelada', 'El pedido está cancelado.');
  end if;
  v_total := round(o.total * 100)::bigint;
  if v_total <= 0 then perform private.receivable_fail('importe_invalido', 'El pedido no tiene importe.'); end if;

  select * into r from public.receivables x where x.order_id = o.id for update;
  if r.id is null or r.cancelled_at is not null then
    v_name := coalesce(nullif(private.receivable_clean(o.customer_name, 170), ''), nullif(private.receivable_clean(o.customer_email, 170), ''));
    v_debtor := private.receivable_resolve_debtor(coalesce(v_name, 'Cliente sin nombre'), p_debtor_id,
      o.customer_id, coalesce(p_new_debtor, false) or v_name is null);
    if r.id is null then
      insert into public.receivables (kind, order_id, debtor_id, debtor_name, customer_id, concept, currency,
                                      amount_cents, issued_on, due_on, note, created_by)
      select 'order', o.id, d.id, d.name, o.customer_id, 'Pedido ' || coalesce(o.public_code, '#' || o.id), 'ARS',
             v_total, (o.created_at at time zone 'America/Argentina/Buenos_Aires')::date, p_due,
             private.receivable_clean(p_note, 1000), auth.uid()
        from public.receivable_debtors d where d.id = v_debtor
      returning * into r;
    else
      -- Se había quitado por error: se reactiva con su historial.
      update public.receivables x set cancelled_at = null, updated_at = now(), debtor_id = v_debtor,
             debtor_name = (select d.name from public.receivable_debtors d where d.id = v_debtor),
             amount_cents = v_total, due_on = p_due, note = private.receivable_clean(p_note, 1000)
       where x.id = r.id returning * into r;
    end if;
  end if;

  -- Con pago o deuda anotados, el pedido ya no vence solo (no cambia su estado ni el stock físico).
  if o.kind = 'yerbas' and o.status = 'pendiente' and o.reservation_held_at is null then
    update public.orders x set reservation_held_at = now(), reservation_original = x.expires_at, updated_at = now()
     where x.id = o.id;
  end if;

  v_pending := greatest(r.amount_cents - private.receivable_paid(r.id), 0);
  if p_mode = 'pagado' and v_pending > 0 then
    perform private.receivable_add_payment(r.id, v_pending, v_date, p_note, 'povmatero', p_key);
  elsif p_mode = 'parcial' then
    perform private.receivable_add_payment(r.id, p_amount, v_date, p_note, 'povmatero', p_key);
  end if;
  return private.receivable_remember(p_key, 'pedido', v_payload, jsonb_build_object('ok', true, 'id', 'o-' || o.id));
end;
$$;

-- Deshacer una marca puesta por error. Solo sin cobros vigentes.
create or replace function public.receivable_unregister_order(p_order_id bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r public.receivables;
begin
  perform private.receivable_admin_only();
  -- Mismo orden de bloqueo que al anotar: primero el pedido.
  perform 1 from public.orders where id = p_order_id for update;
  r := private.receivable_lock('o-' || p_order_id);
  if private.receivable_paid(r.id) > 0 then
    perform private.receivable_fail('tiene_cobros', 'Primero anulá los cobros registrados.');
  end if;
  update public.receivables set cancelled_at = coalesce(cancelled_at, now()), updated_at = now() where id = r.id;
  -- Vuelve a vencer, con margen: quitar una marca no cancela el pedido en el acto.
  update public.orders o
     set reservation_held_at = null, reservation_original = null, updated_at = now(),
         expires_at = case when o.status = 'pendiente'
                           then greatest(o.reservation_original, now() + make_interval(hours => private.yerba_reservation_hours()))
                           else coalesce(o.reservation_original, o.expires_at) end
   where o.id = p_order_id and o.reservation_held_at is not null;
  return jsonb_build_object('ok', true);
end;
$$;

-- El total del pedido cambió con la deuda ya saldada: se actualiza solo a pedido.
create or replace function public.receivable_sync_amount(p_order_id bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r public.receivables;
begin
  perform private.receivable_admin_only();
  perform 1 from public.orders where id = p_order_id for update;
  r := private.receivable_lock('o-' || p_order_id);
  update public.receivables x set amount_cents = round(o.total * 100)::bigint, updated_at = now()
    from public.orders o where x.id = r.id and o.id = x.order_id and o.total > 0;
  return jsonb_build_object('ok', true);
end;
$$;

-- Marcas de pago para la lista de pedidos: { "<pedido>": "pagado" | "parcial" | "pendiente" }.
create or replace function public.receivable_order_states()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.receivable_admin_only();
  return (select coalesce(jsonb_object_agg(r.order_id::text,
            case when private.receivable_paid(r.id) >= r.amount_cents then 'pagado'
                 when private.receivable_paid(r.id) > 0 then 'parcial' else 'pendiente' end), '{}'::jsonb)
            from public.receivables r
           where r.kind = 'order' and private.receivable_live(r.order_id, r.cancelled_at));
end;
$$;

-- ---------------------------------------------------------------------
-- 5. El pedido actualiza su deuda (nunca al revés)
-- ---------------------------------------------------------------------
create or replace function private.receivable_follow_order()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  r      public.receivables;
  v_id   bigint;
begin
  select * into r from public.receivables x where x.order_id = new.id for update;
  if r.id is null then return null; end if;

  if new.status = 'cancelado' and old.status is distinct from 'cancelado' then
    update public.receivables set cancelled_at = coalesce(cancelled_at, now()), updated_at = now() where id = r.id;
  elsif new.total is distinct from old.total and new.total > 0 and r.cancelled_at is null
        and private.receivable_paid(r.id) < r.amount_cents then
    update public.receivables set amount_cents = round(new.total * 100)::bigint, updated_at = now() where id = r.id;
  end if;

  -- Venta «Sin asignar» vinculada a una cuenta: es una identificación explícita.
  if old.customer_id is null and new.customer_id is not null then
    select d.id into v_id from public.receivable_debtors d where d.customer_id = new.customer_id;
    if v_id is null then
      update public.receivable_debtors set customer_id = new.customer_id where id = r.debtor_id and customer_id is null;
      v_id := r.debtor_id;
    end if;
    update public.receivables set debtor_id = v_id, customer_id = new.customer_id, updated_at = now() where id = r.id;
  end if;
  return null;
end;
$$;

drop trigger if exists orders_receivable_follow on public.orders;
create trigger orders_receivable_follow
  after update of status, total, customer_id on public.orders
  for each row execute function private.receivable_follow_order();

-- ---------------------------------------------------------------------
-- 6. Permisos
-- ---------------------------------------------------------------------
do $$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname in ('public', 'private') and p.proname like 'receivable\_%' loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', f);
  end loop;
end $$;

grant execute on function public.receivable_list(text, integer, bigint) to authenticated, service_role;
grant execute on function public.receivable_create(text, text, bigint, text, date, date, uuid, text, bigint, boolean) to authenticated, service_role;
grant execute on function public.receivable_pay(text, bigint, date, text, uuid) to authenticated, service_role;
grant execute on function public.receivable_void_payment(text, text, uuid) to authenticated, service_role;
grant execute on function public.receivable_delete(text, uuid) to authenticated, service_role;
grant execute on function public.receivable_order_payment(bigint, text, uuid, bigint, date, text, date, bigint, boolean) to authenticated;
grant execute on function public.receivable_unregister_order(bigint) to authenticated;
grant execute on function public.receivable_sync_amount(bigint) to authenticated;
grant execute on function public.receivable_order_states() to authenticated;
grant execute on function public.receivable_debtors(text, bigint, bigint, integer) to authenticated, service_role;

commit;
