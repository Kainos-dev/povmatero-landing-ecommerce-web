-- Control DESPUÉS de 20261226000000_receivables.sql (solo lectura). Antes, correr
-- supabase/backups/20261226_respaldo_previo_cuentas_corrientes.sql.
-- Devuelve UNA fila: todo tiene que ser true. («pedidos_sin_cambios» y
-- «stock_sin_cambios» pueden dar false si hubo actividad real después del respaldo.)

with tablas as (
  select c.oid, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where (n.nspname, c.relname) in (('public', 'receivables'), ('public', 'receivable_payments'),
                                    ('public', 'receivable_debtors'), ('private', 'receivable_requests'))
), funciones as (
  select p.oid, n.nspname, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname in ('public', 'private') and p.proname like 'receivable\_%'
)
select
  (select count(*) = 0 from public.receivables)
    and (select count(*) = 0 from public.receivable_payments)
    and (select count(*) = 0 from public.receivable_debtors)                              as sin_deudas_retroactivas,
  (select count(*) = 4 and bool_and(relrowsecurity) from tablas)                          as rls_activa,
  (select count(*) = 0 from pg_policies where tablename like 'receivable%')               as sin_politicas_publicas,
  (select not bool_or(has_table_privilege(r, t.oid, 'select, insert, update, delete'))
     from tablas t, unnest(array['anon', 'authenticated', 'service_role']) r)             as tablas_cerradas,
  (select not bool_or(has_function_privilege('anon', oid, 'execute')) from funciones)     as anon_sin_funciones,
  (select not bool_or(has_function_privilege('authenticated', oid, 'execute'))
     from funciones where nspname = 'private')                                            as ayudas_cerradas,
  has_function_privilege('service_role', 'public.receivable_list(text,integer,bigint)', 'execute')
    and has_function_privilege('service_role', 'public.receivable_debtors(text,bigint,bigint,integer)', 'execute')
    and has_function_privilege('service_role', 'public.receivable_pay(text,bigint,date,text,uuid)', 'execute') as servidor_habilitado,
  not has_function_privilege('service_role', 'public.receivable_order_payment(bigint,text,uuid,bigint,date,text,date,bigint,boolean)', 'execute') as servidor_no_marca_pedidos,
  (select count(*) = 0 from public.orders where reservation_held_at is not null)          as ninguna_reserva_tocada,
  not exists (select 1 from private.respaldo_20261226_orders b
                left join public.orders o on o.id = b.id
               where (o.status, o.total, o.expires_at, o.stock_applied, o.updated_at)
                     is distinct from (b.status, b.total, b.expires_at, b.stock_applied, b.updated_at)) as pedidos_sin_cambios,
  not exists (select 1 from private.respaldo_20261226_product_variants b
                left join public.product_variants v on v.id = b.id
               where (v.stock, v.price) is distinct from (b.stock, b.price))              as stock_sin_cambios;
