-- =====================================================================
-- Vinculaciones iniciales con el mayorista (confirmadas el 2026-12-09).
-- Correr UNA vez en el SQL Editor, DESPUÉS de la migración 20261118000000.
--
--   * 46 presentaciones → producto del mayorista (41 exactas + 5 confirmadas a
--     mano: Baldo Uruguaya 500 g / 1 kg, Canabbis 1 kg, Consentina con
--     Colágeno 500 g / 1 kg).
--   * Sara Compuesta 500 g → excluida (precio manual).
--
-- Cada presentación se busca por nombre de producto + nombre de presentación
-- dentro de la categoría «yerbas» y se verifica contra su id conocido. Si
-- alguna no aparece exactamente una vez, NO se guarda nada (todo o nada).
-- El producto del mayorista se identifica por su id de Tiendanube (persistente)
-- y su SKU. No cambia precios, costos, nombres ni stock: solo crea las
-- vinculaciones y la ficha mínima de cada producto del mayorista (su precio se
-- completa con la primera consulta).
-- =====================================================================
begin;

create temporary table _links (product text, variant text, expected_variant_id bigint,
  supplier_id bigint, sku text, supplier_name text, url text, grams integer) on commit drop;
insert into _links values
    ('Armiño Clásica', '1kg', 99, 350693913, 'Y068', 'Yerba mate Armiño Clasica 1 Kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-mate-armino-clasica-1-kg/', 1000),
    ('Armiño Suave', '1kg', 100, 350693907, 'Y069', 'Yerba Mate Armiño Suave 1 Kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-mate-armino-suave-1-kg/', 1000),
    ('Baldo Brasilera', '1kg', 122, 350693951, 'Y052', 'Yerba Baldo 1 kg Brasilera', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-baldo-1-kg-brasilera/', 1000),
    ('Baldo Uruguaya', '500gr', 70, 350694077, 'Y007', 'Yerba Baldo 500 gr', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-baldo-500-gr/', 500),
    ('Baldo Uruguaya', '1kg', 71, 350694085, 'Y006', 'Yerba Baldo 1 kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-baldo-1-kg/', 1000),
    ('Esmeralda', '1kg', 72, 350693977, 'Y050', 'Yerba Esmeralda 1 kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-esmeralda-1-kg/', 1000),
    ('Canarias Contigo', '1kg', 69, 350694118, 'Y048', 'Yerba Canarias Contigo 1 kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-canarias-contigo-1-kg/', 1000),
    ('Canarias Ed. Especial', '500gr', 64, 350694053, 'Y026', 'Yerba Canarias Edicion Especial 500 gr', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-canarias-edicion-especial-500-gr/', 500),
    ('Canarias Ed. Especial', '1kg', 65, 350694083, 'Y025', 'Yerba Canarias Edicion Especial 1 kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-canarias-edicion-especial-1-kg/', 1000),
    ('Canarias Serena', '500gr', 62, 350694084, 'Y005', 'Yerba Canarias Serena 500 gr', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-canarias-serena-500-gr/', 500),
    ('Canarias Serena', '1kg', 63, 350694119, 'Y004', 'Yerba Canarias Serena 1 kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-canarias-serena-1-kg/', 1000),
    ('Canarias Suave', '1kg', 102, 350693707, 'Y095', 'YERBA CANARIAS SUAVE 1 KG (PAQ. CELESTE)', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-canarias-suave-1-kg-paq-celeste-1xg66/', 1000),
    ('Canarias Te Rojo y Centella', '1kg', 68, 350694114, 'Y029', 'Yerba Canarias Te Rojo y Centella 1 kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-canarias-te-rojo-y-centella-1-kg/', 1000),
    ('Canarias Te Verde y Jengibre', '500gr', 66, 350694052, 'Y028', 'Yerba Canarias Te Verde y Jengibre 500 gr', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-canarias-te-verde-y-jengibre-500-gr/', 500),
    ('Canarias Te Verde y Jengibre', '1kg', 67, 350694124, 'Y027', 'Yerba Canarias Te Verde y Jengibre 1 kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-canarias-te-verde-y-jengibre-1-kg/', 1000),
    ('Canarias Tradicional', '500gr', 5, 350694121, 'Y002', 'Yerba Canarias Tradicional 500 gr', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-canarias-500-gr/', 500),
    ('Canarias Tradicional', '1kg', 6, 350694135, 'Y001', 'Yerba Canarias Tradicional 1 kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-canarias-1-kg/', 1000),
    ('Del Cebador Clásica', '500gr', 120, 368802199, 'Y111', 'YERBA DEL CEBADOR CLASICA 500 GR', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-del-cebador-clasica-500-gr-4zfio/', 500),
    ('Del Cebador Sabor Intenso', '500gr', 121, 368801572, 'Y112', 'YERBA DEL CEBADOR SABOR INTENSO 500 GR', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-del-cebador-sabor-intenso-500-gr-wvneh/', 500),
    ('Pindaré', '500gr', 92, 350694043, 'Y018', 'Yerba Pindaré 500 gr', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-pindare-500-gr/', 500),
    ('Pindaré', '1kg', 93, 350694127, 'Y017', 'Yerba Pindaré 1 kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-pindare-1-kg/', 1000),
    ('Pindaré Padrón Argentino', '500gr', 119, 370024493, 'Y113', 'Yerba Pindaré Padron Argentino 500gr', 'https://yerbasdelabuenamayorista.com.ar/productos/pindare-padron-argentino-500gr-viohk/', 500),
    ('Rei Verde Compuesta', '500gr', 78, 350694048, 'Y033', 'Yerba Rei Verde Compuesta 500 gr', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-rei-verde-compuesta-500-gr/', 500),
    ('Rei Verde Orgánica', '500gr', 77, 350693940, 'Y053', 'Yerba Rei Verde organica 500gr', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-rei-verde-organica-500gr/', 500),
    ('Rei Verde Premium', '500gr', 75, 350694128, 'Y014', 'Yerba Rei Verde Premium 500 gr', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-rei-verde-premium-500-gr/', 500),
    ('Rei Verde Premium', '1kg', 76, 350694112, 'Y013', 'Yerba Rei Verde Premium 1 kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-rei-verde-premium-1-kg/', 1000),
    ('Rei Verde Tradicional', '500gr', 73, 350694058, 'Y009', 'Yerba Rei Verde Tradicional 500 gr', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-rei-verde-tradicional-500-gr/', 500),
    ('Rei Verde Tradicional', '1kg', 74, 350694134, 'Y008', 'Yerba Rei Verde Tradicional 1 kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-rei-verde-tradicional-1-kg/', 1000),
    ('Sara Coco', '500gr', 84, 350693931, 'Y057', 'Yerba Sara Coco 500 gr', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-sara-coco-500-gr/', 500),
    ('Sara Compuesta', '1kg', 87, 350693930, 'Y062', 'Yerba Sara Compuesta 1 kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-sara-compuesta-1-kg/', 1000),
    ('Sara Cúrcuma y Pimienta', '500gr', 85, 350693926, 'Y059', 'Yerba Sara Curcuma y Pimienta 500 gr', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-sara-curcuma-y-pimienta-500-gr/', 500),
    ('Sara Espléndida', '1kg', 83, 350693872, 'Y071', 'Yerba Sara Esplendida 1 kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-sara-esplendida-1-kg-641hy/', 1000),
    ('Sara Extrasuave', '500gr', 81, 350693748, 'Y087', 'Yerba Sara Extra Suave 500 gr', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-sara-extra-suave-500-gr-563au/', 500),
    ('Sara Extrasuave', '1kg', 82, 350694130, 'Y019', 'Yerba Sara Extra Suave 1 kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-sara-extra-suave-1-kg/', 1000),
    ('Sara Tradicional', '500gr', 79, 350693746, 'Y086', 'Yerba Sara Tradicional 500 gr', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-sara-tradicional-500-gr-5n1c4/', 500),
    ('Sara Tradicional', '1kg', 80, 350694132, 'Y020', 'Yerba Sara Tradicional 1 kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-sara-tradicional-1-kg/', 1000),
    ('Barao', '500gr', 88, 350693914, 'Y064', 'Yerba Barao 500 gr', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-barao-500-gr/', 500),
    ('Barao', '1kg', 89, 350693916, 'Y065', 'Yerba Barao 1 kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-barao-1-kg/', 1000),
    ('Canabbis', '1kg', 101, 350693722, 'Y092', 'YERBA MATE CANNABIS 1 KG', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-mate-cannabis-1-kg-192ks/', 1000),
    ('Consentina con Colágeno', '500gr', 94, 350693791, 'Y082', 'Yerba Cosentina Colageno 500 gr', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-mate-cosentina-colageno-500-gr-1ttpz/', 500),
    ('Consentina con Colágeno', '1kg', 95, 350693792, 'Y083', 'Yerba Cosentina Colageno 1 kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-mate-cosentina-colageno-1-kg-1nv3u/', 1000),
    ('La Selva para Nerviosos', '1kg', 98, 350693752, 'Y081', 'Yerba La Selva para Nerviosos 1 kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-mate-la-selva-para-nerviosos-1-kg-ckqah/', 1000),
    ('Uruguay', '500gr', 96, 350693795, 'Y084', 'Yerba Uruguay 500 gr', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-mate-uruguay-500-gr-1dr9p/', 500),
    ('Uruguay', '1kg', 97, 350693798, 'Y085', 'Yerba Uruguay 1 kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-mate-uruguay-1-kg-1y24l/', 1000),
    ('Verdecita', '500gr', 90, 350693933, 'Y056', 'Yerba Mate Verdecita 500 gr', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-mate-verdecita-500-gr/', 500),
    ('Verdecita', '1kg', 91, 350693935, 'Y055', 'Yerba Mate Verdecita 1 kg', 'https://yerbasdelabuenamayorista.com.ar/productos/yerba-mate-verdecita-1-kg/', 1000);

create temporary table _found on commit drop as
select l.*, (select array_agg(v.id) from public.product_variants v
               join public.products p on p.id = v.product_id
               join public.categories c on c.id = p.category_id
              where c.slug = 'yerbas' and p.name = l.product and v.name = l.variant) as ids
  from _links l;

do $$
declare
  v_bad text;
begin
  if (select count(*) from _found) <> 46 then
    raise exception 'No se guardó nada: se esperaban 46 vinculaciones.';
  end if;
  select string_agg(format('%s %s (encontradas: %s)', product, variant, coalesce(array_length(ids, 1), 0)), '; ')
    into v_bad
    from _found
   where coalesce(array_length(ids, 1), 0) <> 1 or ids[1] <> expected_variant_id;
  if v_bad is not null then
    raise exception 'No se guardó nada. Presentaciones que no coinciden: %', v_bad;
  end if;
  if exists (select 1 from public.supplier_links) then
    raise exception 'No se guardó nada: ya hay vinculaciones cargadas.';
  end if;
end $$;

insert into public.supplier_products (id, sku, name, url, grams, unit_price, available, kind)
select supplier_id, sku, supplier_name, url, grams, null, false, 'yerba' from _found
on conflict (id) do nothing;

insert into public.supplier_links (variant_id, supplier_product_id, mode, note)
select expected_variant_id, supplier_id, 'sync', null from _found;

-- Sara Compuesta 500 g: precio manual, sin sincronización.
do $$
declare
  v_ids bigint[];
begin
  select array_agg(v.id) into v_ids
    from public.product_variants v
    join public.products p on p.id = v.product_id
    join public.categories c on c.id = p.category_id
   where c.slug = 'yerbas' and p.name = 'Sara Compuesta' and v.name = '500gr';
  if coalesce(array_length(v_ids, 1), 0) <> 1 or v_ids[1] <> 86 then
    raise exception 'No se guardó nada: Sara Compuesta 500 g no coincide (%).', v_ids;
  end if;
  insert into public.supplier_links (variant_id, supplier_product_id, mode, note)
  values (v_ids[1], null, 'manual', 'El mayorista no la vende en 500 g: precio manual.');
end $$;

select (select count(*) from public.supplier_links where mode = 'sync')   as vinculadas,   -- 46
       (select count(*) from public.supplier_links where mode = 'manual') as excluidas;    -- 1

commit;
