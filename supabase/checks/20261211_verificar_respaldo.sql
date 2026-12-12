-- Verificación (SOLO LECTURA) del respaldo supabase/backups/20261211_respaldo_previo_sincronizacion.sql.
-- Correr después del respaldo. Esperado: respaldo_completo y api_publica_sin_acceso = true,
-- tablas_con_diferencias = (ninguna), huella_respaldo = huella del control C.

with tablas as (
  select p.tablename as tabla,
         b.tablename is not null as respaldada,
         (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from public.%I', p.tablename), false, true, '')))[1]::text::bigint as filas_actuales,
         case when b.tablename is not null then
           (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from private.%I', b.tablename), false, true, '')))[1]::text::bigint
         end as filas_respaldo
    from pg_tables p
    left join pg_tables b on b.schemaname = 'private' and b.tablename = 'respaldo_20261211_' || p.tablename
   where p.schemaname = 'public' and p.tablename <> 'analytics_events'
)
select
  (select count(*) from tablas)                                                     as tablas_a_respaldar,
  (select count(*) from tablas where respaldada)                                    as tablas_respaldadas,
  (select bool_and(respaldada and filas_actuales = filas_respaldo) from tablas)     as respaldo_completo,
  coalesce((select string_agg(tabla, ', ' order by tabla) from tablas
             where not respaldada or filas_actuales is distinct from filas_respaldo), '(ninguna)') as tablas_con_diferencias,
  (select sum(filas_respaldo) from tablas)                                          as filas_respaldadas_total,
  not exists (
    select 1
      from pg_tables b
     cross join (values ('anon'), ('authenticated')) r(rol)
     where b.schemaname = 'private' and b.tablename like 'respaldo\_20261211\_%'
       and has_table_privilege(r.rol, format('private.%I', b.tablename), 'select, insert, update, delete, truncate, references, trigger')
  )                                                                                  as api_publica_sin_acceso,
  (select count(*) from private.respaldo_20261211_product_variants)                  as presentaciones_respaldadas,
  (select md5(string_agg(v.id || ':' || v.price || ':' || coalesce(c.cost::text, '-') || ':' || v.stock, ',' order by v.id))
     from private.respaldo_20261211_product_variants v
     left join private.respaldo_20261211_variant_costs c on c.variant_id = v.id)    as huella_respaldo;
