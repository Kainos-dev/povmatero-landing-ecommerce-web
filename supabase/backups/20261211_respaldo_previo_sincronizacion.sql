-- Respaldo de producción ANTES de 20261118_supplier_sync (2026-12-11).
--
-- Copia cada tabla de «public» (catálogo, precios, costos, stock, imágenes,
-- pedidos, clientes, etc.) a private.respaldo_20261211_<tabla>. No modifica
-- ninguna tabla existente. El esquema «private» no lo expone la API.
-- Se omiten solo los eventos de estadísticas (grandes y no se tocan).
--
-- Correr TODO de una vez en el SQL Editor. Al final devuelve, por tabla, las
-- filas copiadas y la huella de precios/costos/stock: guardá ese resultado.
--
-- Para restaurar un precio/costo puntual desde el respaldo (ejemplo):
--   update public.product_variants v set price = b.price
--     from private.respaldo_20261211_product_variants b where b.id = v.id and v.id = <id>;
-- Para borrar el respaldo cuando ya no haga falta:
--   select format('drop table private.%I;', tablename) from pg_tables
--    where schemaname = 'private' and tablename like 'respaldo\_20261211\_%';

begin;

do $$
declare
  t record;
begin
  if exists (select 1 from pg_tables where schemaname = 'private' and tablename like 'respaldo\_20261211\_%') then
    raise exception 'Ya existe un respaldo del 2026-12-11: no se pisa. Revisalo o borralo antes de repetir.';
  end if;
  for t in
    select tablename from pg_tables
     where schemaname = 'public' and tablename not in ('analytics_events')
     order by tablename
  loop
    execute format('create table private.%I as table public.%I', 'respaldo_20261211_' || t.tablename, t.tablename);
    execute format('revoke all on private.%I from public, anon, authenticated', 'respaldo_20261211_' || t.tablename);
  end loop;
end;
$$;

commit;

-- Resultado: filas por tabla (original vs. respaldo) …
select replace(b.tablename, 'respaldo_20261211_', '') as tabla,
       (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from public.%I', replace(b.tablename, 'respaldo_20261211_', '')), false, true, '')))[1]::text::int as filas_actuales,
       (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from private.%I', b.tablename), false, true, '')))[1]::text::int as filas_respaldo
  from pg_tables b
 where b.schemaname = 'private' and b.tablename like 'respaldo\_20261211\_%'
 order by 1;

-- … y la huella de precios, costos y stock (tiene que coincidir con el control C).
select count(*) as presentaciones,
       md5(string_agg(v.id || ':' || v.price || ':' || coalesce(c.cost::text, '-') || ':' || v.stock, ',' order by v.id)) as huella
  from private.respaldo_20261211_product_variants v
  left join private.respaldo_20261211_variant_costs c on c.variant_id = v.id;
