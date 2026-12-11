-- Control (SOLO LECTURA) DESPUÉS de aplicar precios desde «Sincronización mayorista».
-- Compara contra el respaldo supabase/backups/20261211_respaldo_previo_sincronizacion.sql.
-- Correr cada consulta por separado en el SQL Editor.

-- 1. Cambios aplicados por la sincronización: anterior → nuevo (para el informe).
select p.name as producto, v.name as presentacion, l.supplier_product_id,
       b.price as precio_anterior, v.price as precio_nuevo,
       bc.cost as costo_anterior, c.cost as costo_nuevo,
       ch.auto_applied as automatico, ch.decided_at as aplicado
  from public.supplier_price_changes ch
  join public.product_variants v on v.id = ch.variant_id
  join public.products p on p.id = v.product_id
  left join public.supplier_links l on l.variant_id = v.id
  left join private.respaldo_20261211_product_variants b on b.id = v.id
  left join public.variant_costs c on c.variant_id = v.id
  left join private.respaldo_20261211_variant_costs bc on bc.variant_id = v.id
 where ch.status = 'aplicado'
 order by p.name, v.name;

-- 2. Tiene que devolver 0 filas: ninguna columna de presentaciones cambió salvo
--    el precio, y el precio solo cambió donde hay un cambio aplicado.
select v.id, e.key as columna, to_jsonb(b) -> e.key as antes, e.value as ahora
  from public.product_variants v
  join private.respaldo_20261211_product_variants b on b.id = v.id
  cross join lateral jsonb_each(to_jsonb(v)) e
 where e.value is distinct from to_jsonb(b) -> e.key
   and not (e.key = 'updated_at')
   and not (e.key = 'price' and exists (select 1 from public.supplier_price_changes ch where ch.variant_id = v.id and ch.status = 'aplicado'));

-- 3. Tiene que devolver 0 filas: costos cambiados solo donde hay un cambio aplicado.
select c.variant_id, bc.cost as antes, c.cost as ahora
  from public.variant_costs c
  full join private.respaldo_20261211_variant_costs bc on bc.variant_id = c.variant_id
 where c.cost is distinct from bc.cost
   and not exists (select 1 from public.supplier_price_changes ch where ch.variant_id = coalesce(c.variant_id, bc.variant_id) and ch.status = 'aplicado');

-- 4. Tiene que devolver 0 filas: productos (nombres, descripciones, marcas,
--    publicación…) e imágenes idénticos al respaldo.
select 'products' as tabla, x.id::text, e.key
  from public.products x join private.respaldo_20261211_products b on b.id = x.id
  cross join lateral jsonb_each(to_jsonb(x)) e
 where e.value is distinct from to_jsonb(b) -> e.key and e.key <> 'updated_at'
union all
select 'product_images', x.id::text, e.key
  from public.product_images x join private.respaldo_20261211_product_images b on b.id = x.id
  cross join lateral jsonb_each(to_jsonb(x)) e
 where e.value is distinct from to_jsonb(b) -> e.key
union all
select 'product_images (faltan/sobran)', coalesce(x.id, b.id)::text, null
  from public.product_images x full join private.respaldo_20261211_product_images b on b.id = x.id
 where x.id is null or b.id is null;

-- 5. Solo yerbas: ningún mate ni accesorio tiene cambios aplicados (0 filas).
select ch.variant_id from public.supplier_price_changes ch
 where ch.status = 'aplicado' and not private.is_yerba_variant(ch.variant_id);

-- 6. Stock: movimientos nuevos desde el respaldo (la sincronización no crea
--    ninguno; si aparecen, son ventas/recepciones normales: revisar el motivo).
select m.* from public.inventory_movements m
 where not exists (select 1 from private.respaldo_20261211_inventory_movements b where b.id = m.id)
 order by m.id;
