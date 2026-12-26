-- Respaldo de producción ANTES de 20261226000000_receivables (cuentas corrientes).
--
-- Copia cada tabla de «public» (catálogo, precios, stock, pedidos, clientes, etc.)
-- a private.respaldo_20261226_<tabla>. No modifica ninguna tabla existente. El
-- esquema «private» no lo expone la API. Se omiten los eventos de estadísticas.
--
-- Correr TODO de una vez en el SQL Editor. Devuelve UNA fila: respaldo_completo y
-- api_publica_sin_acceso tienen que ser true. Guardá ese resultado.
--
-- Para borrar el respaldo cuando ya no haga falta:
--   select format('drop table private.%I;', tablename) from pg_tables
--    where schemaname = 'private' and tablename like 'respaldo\_20261226\_%';

begin;

do $$
declare
  t record;
begin
  if exists (select 1 from pg_tables where schemaname = 'private' and tablename like 'respaldo\_20261226\_%') then
    raise exception 'Ya existe un respaldo del 2026-12-26: no se pisa. Revisalo o borralo antes de repetir.';
  end if;
  for t in
    select tablename from pg_tables
     where schemaname = 'public' and tablename not in ('analytics_events')
     order by tablename
  loop
    execute format('create table private.%I as table public.%I', 'respaldo_20261226_' || t.tablename, t.tablename);
    execute format('revoke all on private.%I from public, anon, authenticated', 'respaldo_20261226_' || t.tablename);
  end loop;
end;
$$;

commit;

with tablas as (
  select p.tablename as tabla,
         (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from public.%I', p.tablename), false, true, '')))[1]::text::bigint as actuales,
         (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from private.%I', 'respaldo_20261226_' || p.tablename), false, true, '')))[1]::text::bigint as respaldo
    from pg_tables p
   where p.schemaname = 'public' and p.tablename <> 'analytics_events'
)
select count(*) as tablas,
       sum(respaldo) as filas_respaldadas,
       bool_and(actuales = respaldo) as respaldo_completo,
       not exists (
         select 1 from pg_tables b cross join (values ('anon'), ('authenticated')) r(rol)
          where b.schemaname = 'private' and b.tablename like 'respaldo\_20261226\_%'
            and has_table_privilege(r.rol, format('private.%I', b.tablename), 'select, insert, update, delete')
       ) as api_publica_sin_acceso,
       (select count(*) from private.respaldo_20261226_orders) as pedidos
  from tablas;
