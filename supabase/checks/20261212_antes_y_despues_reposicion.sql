-- Controles (SOLO LECTURA) para 20261212000000_supplier_replenishment.sql.
-- Correr cada consulta por separado en el SQL Editor.

-- A. ANTES de aplicar: todas las columnas true.
select
  to_regprocedure('public.admin_yerba_replenishment()') is null                              as todavia_sin_aplicar,
  to_regclass('public.supplier_links') is not null                                           as sincronizacion_instalada,
  to_regprocedure('public.admin_create_supplier_order(jsonb, text, text, uuid)') is not null as pedidos_a_proveedor,
  to_regprocedure('public.admin_push_test()') is not null                                    as notificaciones;

-- C. FOTO: correrla ANTES y DESPUÉS. Las tres huellas tienen que ser idénticas
--    (salvo ventas o cambios hechos entre medio).
select
  (select md5(string_agg(v.id || ':' || v.price || ':' || coalesce(c.cost::text, '-') || ':' || v.stock, ',' order by v.id))
     from public.product_variants v left join public.variant_costs c on c.variant_id = v.id)             as precios_costos_stock,
  (select md5(string_agg(concat_ws(':', o.id, o.status, o.supplier, o.note, o.created_at, i.id, i.variant_id, i.quantity, i.received_quantity), ',' order by o.id, i.id))
     from public.supplier_orders o left join public.supplier_order_items i on i.supplier_order_id = o.id) as pedidos_a_proveedor,
  (select md5(concat_ws(':', s.auto_fetch, s.auto_apply, (select count(*) from public.supplier_links), (select count(*) from public.supplier_price_changes)))
     from public.supplier_sync_settings s)                                                                as sincronizacion;

-- B. DESPUÉS de aplicar: todas las columnas true.
select
  (select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'supplier_order_items'
      and column_name in ('unit_cost', 'cost_source')) = 2                                    as dos_columnas,
  (select count(*) from public.supplier_order_items where unit_cost is not null) = 0          as pedidos_anteriores_sin_tocar,
  has_function_privilege('authenticated', 'public.admin_yerba_replenishment()', 'execute')    as panel_puede_leer,
  not has_function_privilege('anon', 'public.admin_yerba_replenishment()', 'execute')         as anonimos_no,
  not has_function_privilege('authenticated', 'private.replenishment_costs(bigint[])', 'execute') as interna_privada,
  not has_table_privilege('anon', 'public.supplier_order_items', 'select')                    as anonimos_no_leen_pedidos,
  not has_table_privilege('authenticated', 'public.supplier_order_items', 'insert, update, delete') as sin_escritura_directa,
  (select count(*) from private.replenishment_costs())
    = (select count(*) from public.product_variants v join public.products p on p.id = v.product_id
         join public.categories c on c.id = p.category_id where c.slug = 'yerbas')            as una_fila_por_presentacion,
  (select prosrc like '%nuevos de povmatero.%' from pg_proc where oid = 'public.admin_push_test()'::regprocedure) as marca_en_minusculas;

-- D. Valor de reposición de yerbas según la base (tiene que coincidir con Inicio).
select sum(v.stock * rc.unit_cost) as valor_de_reposicion_de_yerbas,
       count(*) filter (where v.stock > 0 and rc.unit_cost is null) as con_stock_sin_costo
  from private.replenishment_costs() rc
  join public.product_variants v on v.id = rc.variant_id
 where v.is_active and v.track_stock;
