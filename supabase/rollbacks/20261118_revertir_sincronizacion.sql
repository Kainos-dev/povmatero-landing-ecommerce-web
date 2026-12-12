-- =====================================================================
-- SOLO EN CASO DE EMERGENCIA: deshace
--   supabase/migrations/20261118000000_supplier_sync.sql
--   supabase/imports/20261118_vinculaciones_mayorista.sql
--
-- Borra las 6 tablas de la sincronización (consultas, catálogo del mayorista,
-- historial de precios, vinculaciones, propuestas y configuración) y sus
-- funciones. Se PIERDE ese historial y las vinculaciones.
--
-- NO toca productos, presentaciones, precios, costos, stock ni pedidos: los
-- costos y precios que ya se hayan aprobado quedan como están (si hiciera
-- falta volver atrás un cambio, usar «Revertir» en el panel ANTES de esto).
--
-- Antes de correrlo, sacar la tarea diaria de vercel.json o publicar una
-- versión sin /api/sync-mayorista: si no, la tarea fallará (sin tocar nada).
--
-- Si está aplicada 20261212000000_supplier_replenishment.sql, correr ANTES
--   supabase/rollbacks/20261212_revertir_reposicion.sql
-- (los pedidos a proveedor leen estas tablas para el costo de cada línea).
-- =====================================================================

begin;

drop function if exists public.supplier_sync_begin(text);
drop function if exists public.supplier_sync_fail(bigint, text, jsonb);
drop function if exists public.supplier_sync_finish(bigint, jsonb);
drop function if exists public.supplier_apply_changes(bigint[], bigint[]);
drop function if exists public.supplier_reject_changes(bigint[]);
drop function if exists public.supplier_revert_change(bigint);
drop function if exists public.supplier_link_variant(bigint, bigint);
drop function if exists public.supplier_exclude_variant(bigint, text);
drop function if exists public.supplier_unlink_variant(bigint);
drop function if exists public.supplier_set_product_ignored(bigint, boolean);
drop function if exists public.supplier_update_settings(boolean, boolean);

drop function if exists private.supplier_apply_many(bigint[], bigint[], boolean);
drop function if exists private.supplier_apply_one(bigint, boolean, boolean);
drop function if exists private.supplier_build_changes(bigint, bigint);
drop function if exists private.is_yerba_variant(bigint);
drop function if exists private.supplier_require_server();
drop function if exists private.supplier_server_ok();
drop function if exists private.supplier_is_service();
drop function if exists private.yerba_price(numeric);

drop table if exists public.supplier_price_changes;
drop table if exists public.supplier_links;
drop table if exists public.supplier_price_history;
drop table if exists public.supplier_products;
drop table if exists public.supplier_sync_runs;
drop table if exists public.supplier_sync_settings;
drop table if exists private.supplier_server_key;

commit;

-- Control: tiene que devolver 0 filas. (supplier_orders / supplier_order_items
-- y private.supplier_order_summary son de 20261109 y NO se tocan.)
select c.relname from pg_class c
 where c.relnamespace = 'public'::regnamespace
   and c.relname in ('supplier_sync_settings', 'supplier_sync_runs', 'supplier_products',
                     'supplier_price_history', 'supplier_links', 'supplier_price_changes')
union all
select 'private.' || c.relname from pg_class c
 where c.relnamespace = 'private'::regnamespace and c.relname = 'supplier_server_key'
union all
select p.proname from pg_proc p
 where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)
   and (p.proname like 'supplier\_sync\_%' or p.proname like 'supplier\_apply\_%'
        or p.proname in ('yerba_price', 'is_yerba_variant', 'supplier_is_service', 'supplier_server_ok', 'supplier_require_server', 'supplier_build_changes',
                         'supplier_reject_changes', 'supplier_revert_change', 'supplier_link_variant',
                         'supplier_exclude_variant', 'supplier_unlink_variant', 'supplier_set_product_ignored',
                         'supplier_update_settings'));
