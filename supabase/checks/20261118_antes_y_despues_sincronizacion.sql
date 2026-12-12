-- Controles (SOLO LECTURA) para
--   supabase/migrations/20261118000000_supplier_sync.sql
--   supabase/imports/20261118_vinculaciones_mayorista.sql
-- No modifica nada. Correr cada consulta por separado en el SQL Editor.

-- A. ANTES de aplicar: todas las columnas tienen que dar true.
select
  to_regclass('public.supplier_links') is null                                       as todavia_sin_sincronizacion,
  to_regclass('public.supplier_orders') is not null                                  as pedidos_a_proveedor_existen,
  to_regclass('public.variant_costs') is not null                                    as hay_costos_por_presentacion,
  exists (select 1 from public.categories where slug = 'yerbas')                     as hay_categoria_yerbas,
  (select count(*) from public.admin_users) > 0                                      as hay_administradores,
  current_setting('server_version_num')::int >= 150000                              as postgres_15_o_mas;   -- probado en 15 y 17

-- Versión exacta (informativa): select version();

-- C. FOTO de precios y costos de TODO el catálogo. Correrla ANTES y DESPUÉS de
--    migración + vinculaciones: la huella tiene que ser idéntica (aplicar
--    no cambia ningún precio; solo lo hace aprobar en el panel).
select count(*) as presentaciones,
       md5(string_agg(v.id || ':' || v.price || ':' || coalesce(c.cost::text, '-') || ':' || v.stock, ',' order by v.id)) as huella
  from public.product_variants v
  left join public.variant_costs c on c.variant_id = v.id;

-- B. DESPUÉS de aplicar migración + vinculaciones + clave del servidor
--    (supabase/setup/20261118_clave_servidor_sincronizacion.sql): todas las columnas true.
select
  (select count(*) from pg_class where relnamespace = 'public'::regnamespace and relname in
     ('supplier_sync_settings', 'supplier_sync_runs', 'supplier_products',
      'supplier_price_history', 'supplier_links', 'supplier_price_changes')) = 6            as seis_tablas,
  (select bool_and(relrowsecurity) from pg_class where relnamespace = 'public'::regnamespace and relname in
     ('supplier_sync_settings', 'supplier_sync_runs', 'supplier_products',
      'supplier_price_history', 'supplier_links', 'supplier_price_changes'))                 as rls_activa,
  not has_table_privilege('anon', 'public.supplier_links', 'select')                       as anonimos_no_leen_vinculos,
  not has_table_privilege('anon', 'public.supplier_products', 'select')                    as anonimos_no_leen_mayorista,
  not has_table_privilege('authenticated', 'public.supplier_price_changes', 'insert, update, delete') as sin_escritura_directa,
  not has_function_privilege('anon', 'public.supplier_apply_changes(bigint[], bigint[])', 'execute')  as anonimos_no_aplican,
  not has_function_privilege('authenticated', 'private.supplier_apply_one(bigint, boolean, boolean)', 'execute') as internas_privadas,
  (select auto_apply = false from public.supplier_sync_settings)                           as aplicacion_automatica_apagada,
  (select auto_fetch = false from public.supplier_sync_settings)                           as consulta_automatica_apagada,
  has_function_privilege('service_role', 'public.supplier_sync_begin(text)', 'execute')
    and has_function_privilege('service_role', 'public.supplier_sync_finish(bigint, jsonb)', 'execute')
    and has_function_privilege('service_role', 'public.supplier_sync_fail(bigint, text, jsonb)', 'execute') as tarea_diaria_puede_registrar,
  not has_function_privilege('authenticated', 'public.supplier_sync_finish(bigint, jsonb)', 'execute')
    and not has_function_privilege('authenticated', 'public.supplier_sync_fail(bigint, text, jsonb)', 'execute') as catalogo_solo_del_servidor,
  not has_table_privilege('service_role', 'public.supplier_price_changes', 'insert, update, delete')
    and not has_table_privilege('service_role', 'public.supplier_links', 'insert, update, delete')    as clave_secreta_sin_escritura_directa,
  (select count(*) from private.supplier_server_key where length(key_hash) = 32) = 1       as clave_del_servidor_cargada,
  not has_table_privilege('authenticated', 'private.supplier_server_key', 'select')
    and not has_table_privilege('service_role', 'private.supplier_server_key', 'select')  as clave_inaccesible,
  (select count(*) from public.supplier_links where mode = 'sync') = 46                    as vinculadas_46,
  (select count(*) from public.supplier_links where mode = 'manual') = 1                   as excluida_1,
  exists (select 1 from public.supplier_links l join public.product_variants v on v.id = l.variant_id
            join public.products p on p.id = v.product_id
           where l.mode = 'manual' and p.name ilike 'Sara Compuesta%' and v.name ilike '500%') as sara_compuesta_500_manual,
  not exists (select 1 from public.supplier_links l where not private.is_yerba_variant(l.variant_id)) as solo_yerbas,
  (select count(*) from public.supplier_price_changes) = 0                                 as sin_cambios_todavia,
  private.yerba_price(10531) = 12650 and private.yerba_price(10000) = 12000
    and private.yerba_price(10001) = 12050                                                 as formula_igual_al_panel;
