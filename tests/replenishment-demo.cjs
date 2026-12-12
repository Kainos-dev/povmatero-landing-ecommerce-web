// Datos de prueba para revisar «Pedidos a proveedor» y el valor de reposición:
// dos consultas al mayorista (simulado, sin red) con todos los casos. Base AISLADA.
//   5   Canarias Tradicional 500 g  rebajada: $4.780 (tachado $5.200)
//   6   Canarias Tradicional 1 kg   subió entre las dos consultas
//   70  Baldo Uruguaya 500 g        ya no aparece en el mayorista → último precio conocido
//   73  Rei Verde Tradicional 500 g publicó un precio inválido    → último precio conocido
//   86  Sara Compuesta 500 g        excluida                      → costo manual
//   99… Armiño, Canarias Suave…     agotadas en el mayorista (con precio)
//   sin vincular: «Yerba Artesanal» 1 kg (sin costo) y «Edición Aniversario» (sin peso)
"use strict";
const H = require("./supplier-sync-helpers.cjs");
const { fetchCatalog } = require("../api/_lib/mayorista.js");

async function runSync(db, pages, robots) {
  await db.root.query("update public.supplier_sync_runs set started_at = started_at - interval '1 day', finished_at = finished_at - interval '1 day'");
  const cat = await fetchCatalog({ fetchImpl: H.supplierFetch({ pages, robots }), sleep: async () => {} });
  if (!cat.complete) throw new Error(cat.error);
  const b = await db.as("admin", "select public.supplier_sync_begin('manual') r");
  if (!b.ok || !b.val.run_id) throw new Error(b.message ?? JSON.stringify(b.val));
  const f = await db.as("service", "select public.supplier_sync_finish($1, $2::jsonb) r", [b.val.run_id, JSON.stringify({ declared: cat.declared, pages: cat.pages, requests: cat.requests, products: cat.products })]);
  if (!f.ok) throw new Error(f.message);
  return cat;
}

async function seedDemo(db) {
  const { root } = db;
  const fx = H.supplierPages();
  const spOf = async (v) => Number((await root.query("select supplier_product_id s from public.supplier_links where variant_id = $1", [v])).rows[0].s);
  const sp = { trad500: await spOf(5), trad1kg: await spOf(6), baldo500: await spOf(70), rei500: await spOf(73) };

  const extra = {};
  const cat = (await root.query("select id from public.categories where slug = 'yerbas'")).rows[0].id;
  for (const [key, name, variant] of [["noCost", "Yerba Artesanal", "1kg"], ["noWeight", "Yerba Colección", "Edición Aniversario"]]) {
    const p = (await root.query("insert into public.products (category_id, slug, name, is_active) values ($1, $2, $3, true) returning id", [cat, `demo-${key.toLowerCase()}`, name])).rows[0].id;
    extra[key] = Number((await root.query("insert into public.product_variants (product_id, name, price, stock) values ($1, $2, 9000, 0) returning id", [p, variant])).rows[0].id);
  }
  await root.query("insert into public.variant_costs (variant_id, cost) values ($1, 7000)", [extra.noWeight]);
  await root.query("insert into public.variant_costs (variant_id, cost) values (86, 5100) on conflict (variant_id) do update set cost = 5100");
  await root.query("insert into public.inventory_movements (variant_id, movement_type, quantity, reason) values ($1, 'entrada', 2, 'carga de prueba')", [extra.noCost]);

  // Pedido anterior a la migración: sin costos.
  const old = (await root.query("insert into public.supplier_orders (supplier, status, received_at, created_at) values ('Mayorista', 'recibido', now() - interval '20 days', now() - interval '22 days') returning id")).rows[0].id;
  await root.query("insert into public.supplier_order_items (supplier_order_id, variant_id, product_name, variant_name, quantity, received_quantity) values ($1, 6, 'Canarias Tradicional', '1kg', 10, 10)", [old]);

  const cat1 = await runSync(db, fx.pages, fx.robots);
  const price1 = cat1.products.find((p) => p.id === sp.trad1kg).unit_price;
  // Pedido guardado con los precios de la primera consulta.
  const saved = await db.as("admin", "select public.admin_create_supplier_order($1::jsonb, 'Mayorista', 'Nota interna de prueba') r", [JSON.stringify([{ variant_id: 6, quantity: 10 }, { variant_id: 86, quantity: 4 }, { variant_id: extra.noCost, quantity: 1 }])]);
  if (!saved.ok) throw new Error(saved.message);

  const price2 = price1 + 500;
  const pages = fx.pages.map((h) => {
    let x = H.setDiscount(h, sp.trad500, { price: 4780, compareAt: 5200 });
    x = H.setPrice(x, sp.trad1kg, price2);
    x = H.setPrice(x, sp.rei500, 0);
    return H.setDeclared(H.removeProduct(x, sp.baldo500), cat1.declared - 1);
  });
  await runSync(db, pages, fx.robots);
  return { sp, extra, oldOrder: Number(old), savedOrder: Number(saved.val.id), price1, price2, baldo500: cat1.products.find((p) => p.id === sp.baldo500).unit_price, rei500: cat1.products.find((p) => p.id === sp.rei500).unit_price, pages, robots: fx.robots };
}
module.exports = { seedDemo, runSync };
