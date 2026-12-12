// Precios del mayorista con y sin descuentos (Tiendanube).
//
//   * Tarjetas REALES guardadas el 2026-12-11 (fixtures/mayorista-rebajados-20261211.html.gz):
//     Y002 Canarias 500 g rebajada ($4.780, tachado $4.980), Y001 y Y068 sin rebaja.
//     Esos precios se compararon a mano con la ficha de cada producto en la web.
//   * Rebajas, descuentos por medio de pago y por cantidad simulados sobre las
//     páginas del 2026-12-09.
//   * Recorrido completo en la base: el costo propuesto y aplicado es el precio
//     rebajado y el de venta sale de la fórmula (costo × 1,20 → múltiplo de $50).
//
//   PW=<carpeta con node_modules> node tests/supplier-sync-prices-test.cjs
"use strict";
const fs = require("fs"), path = require("path"), zlib = require("zlib");
const H = require("./supplier-sync-helpers.cjs");
const { parsePage, parseShownPrice, fetchCatalog } = require("../api/_lib/mayorista.js");

let ok = 0, fail = 0;
const check = (n, c, d = "") => { c ? ok++ : fail++; console.log(`${c ? "OK   " : "FALLA"} ${n}${!c && d !== "" ? "  → " + JSON.stringify(d) : ""}`); };
const num = (x) => (x == null ? null : Number(x));

const REAL = zlib.gunzipSync(fs.readFileSync(path.join(__dirname, "fixtures/mayorista-rebajados-20261211.html.gz"))).toString("utf8");
const fx = H.supplierPages();
const Y002 = 350694121;                                   // Canarias Tradicional 500 g
const pageOf = (id) => fx.pages.findIndex((p) => p.includes(`product-item-${id}"`));
const itemOf = (html, id) => parsePage(html).items.find((x) => x.id === id);

(async () => {
  // ---------- Formato del precio que muestra la web ----------
  check("parseShownPrice: «$4.780,00» → 4780", parseShownPrice(" $4.780,00 ") === 4780);
  check("parseShownPrice: «$10.261,50» → 10261.5", parseShownPrice("$10.261,50") === 10261.5);
  check("parseShownPrice: vacío → null", parseShownPrice("  ") === null && parseShownPrice(null) === null);

  // ---------- Tarjetas reales del 2026-12-11 ----------
  const real = parsePage(REAL);
  const bySku = Object.fromEntries(real.items.map((i) => [i.sku, i]));
  check("reales: se leen las 3 tarjetas sin ilegibles", real.items.length === 3 && real.unreadable === 0, real);
  check("REAL rebajada Y002: costo = precio rebajado 4.780 (no el tachado 4.980)", bySku.Y002?.unit_price === 4780, bySku.Y002);
  check("REAL rebajada Y002: el tachado queda solo como nota", /tachado 4980 \(no se usa\)/.test(bySku.Y002?.quantity_promo ?? ""), bySku.Y002?.quantity_promo);
  check("REAL rebajada Y002: el descuento por cantidad no se aplica (queda como nota)", /4% Comprando 40 o más/.test(bySku.Y002?.quantity_promo ?? "") && bySku.Y002.unit_price === 4780);
  check("REAL sin rebaja Y001: 10.261 (lo que muestra su ficha)", bySku.Y001?.unit_price === 10261 && !/tachado/.test(bySku.Y001?.quantity_promo ?? ""), bySku.Y001);
  check("REAL sin rebaja Y068: 12.574 (lo que muestra su ficha)", bySku.Y068?.unit_price === 12574 && bySku.Y068?.quantity_promo == null, bySku.Y068);

  // ---------- Simulados sobre las páginas del 2026-12-09 ----------
  const pi = pageOf(Y002);
  const base = fx.pages[pi];
  check("sin rebaja: precio publicado 4.980", itemOf(base, Y002).unit_price === 4980);

  let html = H.setDiscount(base, Y002, { price: 4500, compareAt: 4980 });
  let it = itemOf(html, Y002);
  check("rebaja simulada: toma 4.500 (rebajado), nunca 4.980 (tachado)", it.unit_price === 4500, it);

  const Y001 = 350694135, p1 = fx.pages[pageOf(Y001)];
  it = itemOf(H.setDiscount(p1, Y001, { price: 10000, compareAt: 12500 }), Y001);
  check("rebaja de 5 cifras ($12.500 → $10.000): toma 10.000", it.unit_price === 10000 && /tachado 12500/.test(it.quantity_promo), it);
  it = itemOf(H.setPrice(p1, Y001, 11287), Y001);
  check("aumento de 5 cifras ($11.287) leído igual en datos, JSON-LD y HTML", it.unit_price === 11287, it);

  html = H.setPaymentDiscount(H.setDiscount(base, Y002, { price: 4500, compareAt: 4980 }), Y002, 4050);
  it = itemOf(html, Y002);
  check("descuento por medio de pago (transferencia $4.050): se ignora, sigue 4.500", it.unit_price === 4500, it);

  html = H.setPaymentDiscount(base, Y002, 4482);
  check("descuento por medio de pago sin rebaja: se ignora, sigue 4.980", itemOf(html, Y002).unit_price === 4980);

  html = H.setPrice(base, Y002, 4980, { shown: 4780 });
  it = itemOf(html, Y002);
  check("la web muestra otro precio que los datos → inválido (no se actualiza)", it.unit_price === null && /la web muestra 4780/.test(it.raw_price ?? ""), it);

  html = base.replace(/(data-store="product-item-350694121"[\s\S]*?)("price": ")[^"]*(")/, "$1$24780$3");
  it = itemOf(html, Y002);
  check("JSON-LD distinto de los datos de la tarjeta → inválido", it.unit_price === null, it);

  html = H.setDiscount(base, Y002, { price: 4980, compareAt: 4980 });
  it = itemOf(html, Y002);
  check("«rebajado» igual al tachado (dato incoherente) → inválido", it.unit_price === null, it);

  html = base.replace(/(data-store="product-item-350694121"[\s\S]*?)data-component="product-list-item\.final-price"/, "$1data-component=\"otro\"");
  check("si el tema no muestra el precio en el listado, vale el de datos + JSON-LD", itemOf(html, Y002).unit_price === 4980);

  // Ningún otro producto se ve afectado por los helpers.
  const all = fx.pages.flatMap((p) => parsePage(p).items);
  check("las 108 tarjetas del 2026-12-09 siguen válidas con el control del HTML", all.length === 108 && all.every((x) => x.unit_price > 0), all.filter((x) => !(x.unit_price > 0)).map((x) => x.sku));

  // ---------- Recorrido completo en la base ----------
  const db = await H.startDb({ port: 54356 });
  try {
    await H.seedCatalog(db.root);
    await db.root.query("update public.supplier_sync_settings set auto_fetch = true");
    const pages = fx.pages.slice();
    pages[pi] = H.setPaymentDiscount(H.setDiscount(base, Y002, { price: 4780, compareAt: 4980 }), Y002, 4300);
    const cat = await fetchCatalog({ fetchImpl: H.supplierFetch({ pages, robots: fx.robots }), sleep: async () => {} });
    check("catálogo completo con la rebaja", cat.complete && cat.products.length === 108, cat.error);
    const b = await db.as("service", "select public.supplier_sync_begin('cron') r");
    const f = await db.as("service", "select public.supplier_sync_finish($1, $2::jsonb) r",
      [b.val.run_id, JSON.stringify({ declared: cat.declared, pages: cat.pages, requests: cat.requests, products: cat.products })]);
    check("la consulta se registra bien", f.ok && f.val?.status === "ok", f.message ?? f.val);
    const sp = (await db.root.query("select unit_price, quantity_promo from public.supplier_products where id = $1", [Y002])).rows[0];
    check("supplier_products guarda 4.780 y la nota del tachado", num(sp.unit_price) === 4780 && /tachado 4980/.test(sp.quantity_promo), sp);
    const ch = (await db.root.query("select id, new_cost, new_price, flags from public.supplier_price_changes where variant_id = 5 and status = 'pendiente'")).rows[0];
    const expected = Math.ceil((4780 * 1.2) / 50) * 50;   // 5.736 → 5.750
    check(`propuesta Canarias 500 g: costo 4.780 → venta ${expected} (fórmula)`, num(ch?.new_cost) === 4780 && num(ch?.new_price) === expected, ch);
    check("fórmula del panel da lo mismo", H.loadPanelYerbaPrice()(4780) === expected);
    const before = (await db.root.query("select stock, name from public.product_variants where id = 5")).rows[0];
    const ap = await db.as("admin", "select public.supplier_apply_changes($1::bigint[], $2::bigint[]) r", [[ch.id], []]);
    const after = (await db.root.query("select v.price, v.stock, v.name, c.cost from public.product_variants v join public.variant_costs c on c.variant_id = v.id where v.id = 5")).rows[0];
    check("aplicada: costo 4.780 y precio 5.750; stock y nombre intactos",
      ap.ok && num(after.cost) === 4780 && num(after.price) === expected && after.stock === before.stock && after.name === before.name, { ap: ap.message, after });
  } catch (e) {
    fail++;
    console.error("FALLA inesperada:", e);
  } finally {
    await db.stop();
  }

  console.log(`\n${ok} OK · ${fail} falla(s)`);
  process.exitCode = fail ? 1 : 0;
})();
