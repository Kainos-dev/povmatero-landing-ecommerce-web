-- =====================================================================
-- SOLO EN CASO DE EMERGENCIA: deshace 20261226000000_receivables.sql.
-- Antes, publicar una versión del sitio sin cuentas corrientes.
--
-- BORRA todas las deudas y el historial de cobros. Si hay alguna cargada, se
-- niega a correr. Para borrarlas igual (después de exportarlas), ejecutar en la
-- misma consulta, ANTES de este archivo:
--     set povmatero.borrar_cuentas = 'si';
-- No toca stock, clientes ni precios. Las reservas sostenidas por un pago o
-- deuda vuelven a tener vencimiento (con al menos 12 h de margen).
-- =====================================================================
begin;

do $$
declare v_n bigint := 0;
begin
  if to_regclass('public.receivables') is not null then
    execute 'select count(*) from public.receivables' into v_n;
  end if;
  if v_n > 0 and coalesce(current_setting('povmatero.borrar_cuentas', true), '') <> 'si' then
    raise exception 'Hay % deuda(s) cargada(s): no se revierte para no perder el historial.', v_n;
  end if;
end $$;

drop trigger if exists orders_receivable_follow on public.orders;
drop trigger if exists orders_receivable_keep_reservation on public.orders;

do $$
begin
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'orders' and column_name = 'reservation_held_at') then
    execute $q$update public.orders
       set expires_at = case when status = 'pendiente' then greatest(reservation_original, now() + interval '12 hours')
                             else coalesce(reservation_original, expires_at) end
     where reservation_held_at is not null$q$;
  end if;
end $$;
alter table public.orders drop column if exists reservation_held_at, drop column if exists reservation_original;

do $$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname in ('public', 'private') and p.proname like 'receivable\_%' loop
    execute format('drop function if exists %s cascade', f);
  end loop;
end $$;

drop table if exists private.receivable_requests;
drop table if exists public.receivable_payments;
drop table if exists public.receivables;
drop table if exists public.receivable_debtors;

commit;
