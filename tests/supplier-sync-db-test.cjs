// Sincronización con el mayorista (migración 20261118 + vinculaciones iniciales)
// sobre Postgres embebido, con RLS y roles reales. Sin red: el mayorista se
// simula con sus páginas reales guardadas el 2026-12-09.
//
//   PW=<carpeta con node_modules> node tests/supplier-sync-db-test.cjs
"use strict";
const H = require("./supplier-sync-helpers.cjs");
const { fetchCatalog } = require("../api/_lib/mayorista.js");

let ok = 0, fail = 0;
const check = (name, cond, detail = "") => {
  cond ? ok++ : fail++;
  console.log(`${cond ? "OK   " : "FALLA"} ${name}${!cond && detail !== "" ? "  → " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`);
};
const yerbaPrice = H.loadPanelYerbaPrice();
const num = (x) => (x == null ? null : Number(x));

// Ids del mayorista (Tiendanube) usados en los escenarios.
const SP = { Y001: 350694135, Y002: 350694121, Y004: 350694119, Y006: 350694085, Y007: 350694077, Y008: 350694134, Y009: 350694058, Y013: 350694112, Y020: 350694132 };
// Variantes de Povmatero correspondientes.
const V = { canariasTrad1kg: 6, canariasTrad500: 5, serena1kg: 63, baldoUru1kg: 71, baldoUru500: 70, reiTrad1kg: 74, reiTrad500: 73, reiPremium1kg: 76, saraTrad1kg: 80, saraComp500: 86 };
const AGOTADAS = [99, 100, 102, 96, 97, 101];   // Armiño ×2, Canarias Suave 1 kg, Uruguay ×2, Canabbis

(async () => {
  const db = await H.startDb({ port: 54342 });
  const { root, as } = db;
  const q = async (sql, p) => (await root.query(sql, p)).rows;
  const one = async (sql, p) => (await root.query(sql, p)).rows[0];
  try {
    await H.seedCatalog(root);
    const st0 = await one("select auto_fetch, auto_apply from public.supplier_sync_settings");
    check("al instalar: consulta automática y aplicación automática desactivadas", st0.auto_fetch === false && st0.auto_apply === false, st0);
    await as("admin", "select public.supplier_update_settings(true, null)");   // para probar la tarea diaria
    const fx = H.supplierPages();
    const base = fx.pages;

    // Corre una sincronización completa como lo hace /api/sync-mayorista.
    async function sync(pages, { who = "service", trigger = "cron", fetchOpts = {} } = {}) {
      const log = [];
      const cat = await fetchCatalog({ fetchImpl: H.supplierFetch({ pages, robots: fx.robots, log, ...fetchOpts }), sleep: async () => {} });
      const b = await as(who, "select public.supplier_sync_begin($1) r", [trigger]);
      if (!b.ok) return { begin: b, cat, log };
      if (b.val.skip) return { skip: b.val.skip, cat, log };
      const runId = b.val.run_id;
      let r;
      if (cat.complete) {
        r = await as("service", "select public.supplier_sync_finish($1, $2::jsonb) r", [runId, JSON.stringify({ declared: cat.declared, pages: cat.pages, requests: cat.requests, products: cat.products })]);
      } else {
        r = await as("service", "select public.supplier_sync_fail($1, $2, $3::jsonb) r", [runId, cat.error, JSON.stringify({ declared: cat.declared, extracted: cat.products.length, pages: cat.pages, requests: cat.requests, incompleto: true })]);
      }
      const run = await one("select * from public.supplier_sync_runs where id = $1", [runId]);
      return { runId, res: r, run, cat, log };
    }
    // Las reglas de frecuencia (una por día / 2 min) se saltean moviendo el reloj de las ejecuciones.
    const ageRuns = () => root.query("update public.supplier_sync_runs set started_at = started_at - interval '2 days'");
    const pending = (variant) => one("select * from public.supplier_price_changes where variant_id = $1 and status = 'pendiente'", [variant]);
    const current = async (variant) => {
      const r = await one("select v.price, v.stock, v.name, c.cost from public.product_variants v left join public.variant_costs c on c.variant_id = v.id where v.id = $1", [variant]);
      return { price: num(r.price), cost: num(r.cost), stock: r.stock, name: r.name };
    };
    const supPrice = (cat, id) => cat.products.find((p) => p.id === id)?.unit_price;
    const apply = (ids, formula = [], who = "admin") => as(who, "select public.supplier_apply_changes($1::bigint[], $2::bigint[]) r", [ids, formula]);

    // =================== A. Fórmula ===================
    const values = [];
    for (let c = 1; c <= 50000; c++) values.push(c / 100);                       // $0,01 … $500,00, todos los centavos
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < 20000; i++) values.push(Math.round(rnd() * 20000000) / 100);   // hasta $200.000
    values.push(6000, 10531, 12083, 12083.34, 12083.33, 4980, 15562, 0.5, 41.66, 41.67, 99999.99);
    const sqlPrices = (await q("select c::text c, private.yerba_price(c)::text p from unnest($1::numeric[]) c", [values.map(String)]));
    const mismatch = sqlPrices.filter((r) => Number(r.p) !== yerbaPrice(Number(r.c)));
    check(`fórmula: private.yerba_price = yerbaPrice() del panel en ${values.length} costos`, mismatch.length === 0, mismatch.slice(0, 5));
    check("fórmula: casos conocidos (6000→7200, 10531→12650, 12083→14500, 4980→6000)",
      yerbaPrice(6000) === 7200 && yerbaPrice(10531) === 12650 && yerbaPrice(12083) === 14500 && yerbaPrice(4980) === 6000);

    // =================== B. Vinculaciones iniciales ===================
    const links = await q("select variant_id, supplier_product_id, mode from public.supplier_links order by variant_id");
    check("vinculaciones: 46 sincronizadas + 1 excluida", links.filter((l) => l.mode === "sync").length === 46 && links.filter((l) => l.mode === "manual").length === 1);
    check("Sara Compuesta 500 g excluida (precio manual)", links.some((l) => Number(l.variant_id) === V.saraComp500 && l.mode === "manual"));
    const linkOf = (v) => Number(links.find((l) => Number(l.variant_id) === v)?.supplier_product_id);
    check("las 5 confirmadas a mano: Baldo Uruguaya→Y007/Y006, Canabbis→Y092, Consentina→Y082/Y083",
      linkOf(70) === SP.Y007 && linkOf(71) === SP.Y006 && linkOf(101) === 350693722 && linkOf(94) === 350693791 && linkOf(95) === 350693792);
    const reimport = await as("postgres", require("fs").readFileSync(H.ROOT + "/supabase/imports/20261118_vinculaciones_mayorista.sql", "utf8"));
    check("el SQL de vinculaciones no se puede correr dos veces (todo o nada)", !reimport.ok && /ya hay vinculaciones/.test(reimport.message), reimport.message);

    // =================== C. Primera sincronización ===================
    const before = await q("select v.id, v.price, v.stock, v.name, c.cost from public.product_variants v left join public.variant_costs c on c.variant_id = v.id order by v.id");
    const movesBefore = (await one("select count(*)::int n from public.inventory_movements")).n;
    const s1 = await sync(base);
    check("catálogo completo: 108 de 108 (declarado por el mayorista), 10 pedidos", s1.cat.complete && s1.cat.declared === 108 && s1.cat.products.length === 108 && s1.cat.requests === 10, s1.cat.error);
    check("ejecución registrada como ok con cantidades", s1.run.status === "ok" && s1.run.declared_count === 108 && s1.run.extracted_count === 108);
    const kinds = await q("select kind, count(*)::int n from public.supplier_products group by 1");
    check("104 yerbas y 4 accesorios (latas) en el catálogo", kinds.find((k) => k.kind === "yerba")?.n === 104 && kinds.find((k) => k.kind === "accesorio")?.n === 4, kinds);
    const props = await q("select * from public.supplier_price_changes where status = 'pendiente'");
    check("46 propuestas, una por presentación vinculada", props.length === 46 && new Set(props.map((p) => p.variant_id)).size === 46);
    check("ninguna propuesta para Sara Compuesta 500 g ni para el mate", !props.some((p) => [V.saraComp500, H.MATE_VARIANT].includes(Number(p.variant_id))));
    const wrongCost = props.filter((p) => num(p.new_cost) !== supPrice(s1.cat, Number(p.supplier_product_id)));
    check("nuevo costo = precio unitario publicado (sin descuentos por cantidad)", wrongCost.length === 0, wrongCost.map((p) => p.variant_id));
    const baldo = await one("select quantity_promo, unit_price from public.supplier_products where id = $1", [SP.Y006]);
    check("el descuento por cantidad se guarda como dato y no se aplica (Baldo 1 kg: $10.531)", /Comprando/.test(baldo.quantity_promo) && num(baldo.unit_price) === 10531, baldo);
    const wrongPrice = props.filter((p) => p.price_mode === "formula" && num(p.new_price) !== yerbaPrice(num(p.new_cost)));
    check("precio nuevo = costo × 1,20 ↑ $50 en todas las de fórmula", wrongPrice.length === 0, wrongPrice.map((p) => p.variant_id));
    const ago = props.filter((p) => p.flags.includes("agotado")).map((p) => Number(p.variant_id)).sort();
    check("agotadas en el mayorista quedan marcadas (6)", JSON.stringify(ago) === JSON.stringify([...AGOTADAS].sort()), ago);
    const manual = await pending(H.MANUAL_PRICE_VARIANT), noCost = await pending(H.NO_COST_VARIANT);
    check("precio manual detectado: se propone solo el costo", manual.price_mode === "manual" && manual.new_price === null && manual.flags.includes("precio_manual"));
    check("sin costo anterior: precio manual + alerta", noCost.price_mode === "manual" && noCost.flags.includes("sin_costo_anterior"));
    const after = await q("select v.id, v.price, v.stock, v.name, c.cost from public.product_variants v left join public.variant_costs c on c.variant_id = v.id order by v.id");
    check("consultar NO cambia nada en Povmatero (precios, costos, stock, nombres)", JSON.stringify(before) === JSON.stringify(after));

    // =================== D. Aplicar ===================
    const clean = props.filter((p) => !p.flags.length).map((p) => Number(p.id));
    const firstOne = clean[0];
    const r1 = await apply([firstOne]);
    check("aprobar una sola", r1.ok && r1.val[0].result === "aplicado", r1.message ?? r1.val);
    const rest = await apply(clean.slice(1));
    check(`aprobar en conjunto (${clean.length - 1})`, rest.ok && rest.val.every((x) => x.result === "aplicado"), rest.message ?? rest.val.filter((x) => x.result !== "aplicado"));
    const applied = await q("select c.*, v.price cur_price, vc.cost cur_cost from public.supplier_price_changes c join public.product_variants v on v.id = c.variant_id left join public.variant_costs vc on vc.variant_id = c.variant_id where c.status = 'aplicado'");
    check("costo y precio quedaron como en la propuesta", applied.every((a) => num(a.cur_cost) === num(a.new_cost) && num(a.cur_price) === num(a.new_price)));
    check("quién y cuándo quedó registrado", applied.every((a) => a.decided_by === H.USERS.admin.id && a.decided_at));
    const rm = await apply([Number(manual.id)]);
    const m1 = await current(H.MANUAL_PRICE_VARIANT);
    check("precio manual respetado al aplicar: cambia el costo, el precio sigue $16.400", rm.val[0].result === "aplicado" && m1.price === 16400 && m1.cost === num(manual.new_cost), m1);
    const rn = await apply([Number(noCost.id)], [Number(noCost.id)]);
    const n1 = await current(H.NO_COST_VARIANT);
    check("si el admin elige «usar fórmula» en un precio manual, se aplica la fórmula", rn.val[0].result === "aplicado" && n1.price === yerbaPrice(n1.cost), n1);
    const agoProp = await pending(AGOTADAS[0]);
    check("las agotadas siguen pendientes de revisión", agoProp && agoProp.status === "pendiente");
    const ra = await apply([Number(agoProp.id)]);
    check("una agotada se puede aprobar a mano", ra.val[0].result === "aplicado");
    const stockAfter = await q("select id, stock, name from public.product_variants order by id");
    check("stock y nombres intactos", JSON.stringify(stockAfter) === JSON.stringify(before.map((b) => ({ id: b.id, stock: b.stock, name: b.name }))));
    check("ningún movimiento de inventario nuevo", (await one("select count(*)::int n from public.inventory_movements")).n === movesBefore);
    const mate = await current(H.MATE_VARIANT);
    check("el mate no cambió", mate.price === 30000 && mate.cost === 20000);

    // =================== E. Misma consulta otra vez ===================
    await ageRuns();
    const nChanges = (await one("select count(*)::int n from public.supplier_price_changes")).n;
    const s2 = await sync(base);
    const nChanges2 = (await one("select count(*)::int n from public.supplier_price_changes")).n;
    check("repetir la consulta sin cambios no crea propuestas nuevas ni duplica", s2.run.status === "ok" && nChanges2 === nChanges, { nChanges, nChanges2 });
    check("…y no agrega historial de precios", (await one("select count(*)::int n from public.supplier_price_history where run_id = $1", [s2.runId])).n === 0);

    // =================== F. Aumentos y bajas ===================
    await ageRuns();
    const up = Math.round(supPrice(s1.cat, SP.Y001) * 1.1), down = Math.round(supPrice(s1.cat, SP.Y002) * 0.9);
    let pages = base.map((h) => H.setPrice(H.setPrice(h, SP.Y001, up), SP.Y002, down));
    const s3 = await sync(pages);
    const pUp = await pending(V.canariasTrad1kg), pDown = await pending(V.canariasTrad500);
    check("aumento del 10 %: propuesta con precio mayor", pUp && num(pUp.new_cost) === up && num(pUp.new_price) > num(pUp.old_price), pUp);
    check("baja del 10 %: propuesta con precio menor", pDown && num(pDown.new_cost) === down && num(pDown.new_price) < num(pDown.old_price), pDown);
    check("…sin alerta de variación (≤ 25 %)", !pUp.flags.includes("variacion_alta") && !pDown.flags.includes("variacion_alta"));
    check("historial: solo los 2 precios que cambiaron", (await one("select count(*)::int n from public.supplier_price_history where run_id = $1", [s3.runId])).n === 2);
    await apply([Number(pUp.id), Number(pDown.id)]);
    const cUp = await current(V.canariasTrad1kg), cDown = await current(V.canariasTrad500);
    check("aplicados: suben y bajan costo y precio", cUp.cost === up && cUp.price === yerbaPrice(up) && cDown.cost === down && cDown.price === yerbaPrice(down), { cUp, cDown });

    // =================== G. Variaciones anormales + aplicación automática ===================
    await ageRuns();
    await as("admin", "select public.supplier_update_settings(null, true)");
    const big = Math.round(supPrice(s1.cat, SP.Y006) * 1.4), drop = Math.round(supPrice(s1.cat, SP.Y007) * 0.7), small = Math.round(supPrice(s1.cat, SP.Y004) * 1.05);
    const spManual = Number((await one("select supplier_product_id from public.supplier_links where variant_id = $1", [H.MANUAL_PRICE_VARIANT])).supplier_product_id);
    const manualBefore = await current(H.MANUAL_PRICE_VARIANT);
    const manualNew = Math.round(supPrice(s1.cat, spManual) * 1.05);
    pages = pages.map((h) => H.setPrice(H.setPrice(H.setPrice(H.setPrice(h, SP.Y006, big), SP.Y007, drop), SP.Y004, small), spManual, manualNew));
    const s4 = await sync(pages);
    const pBig = await pending(V.baldoUru1kg), pDrop = await pending(V.baldoUru500), cSmall = await current(V.serena1kg);
    check("+40 % → pendiente con alerta «variación alta»", pBig && pBig.flags.includes("variacion_alta"));
    check("−30 % → pendiente con alerta «variación alta»", pDrop && pDrop.flags.includes("variacion_alta"));
    check("aplicación automática: el +5 % se aplicó solo", cSmall.cost === small && cSmall.price === yerbaPrice(small), cSmall);
    const autoRow = await one("select auto_applied, decided_by from public.supplier_price_changes where variant_id = $1 and status = 'aplicado' order by id desc limit 1", [V.serena1kg]);
    check("…marcado como automático (sin usuario)", autoRow.auto_applied === true && autoRow.decided_by === null);
    const agoStill = await q("select variant_id from public.supplier_price_changes where status = 'pendiente' and 'agotado' = any(flags)");
    check("…las agotadas no se aplicaron solas", agoStill.length === AGOTADAS.length - 1, agoStill);
    check("…ni las de variación alta", (await current(V.baldoUru1kg)).cost !== big && (await current(V.baldoUru500)).cost !== drop);
    const pManual = await pending(H.MANUAL_PRICE_VARIANT);
    const manualAfter = await current(H.MANUAL_PRICE_VARIANT);
    check("…ni las de precio manual (+5 %, solo alerta «precio manual»): quedan pendientes, costo y precio intactos",
      pManual && pManual.flags.length === 1 && pManual.flags[0] === "precio_manual" && JSON.stringify(manualAfter) === JSON.stringify(manualBefore), { pManual, manualAfter, manualBefore });
    const autoWithFlags = await one("select count(*)::int n from public.supplier_price_changes where auto_applied and cardinality(flags) > 0");
    check("…ninguna propuesta con alguna alerta se aplicó automáticamente", autoWithFlags.n === 0);
    check("estadísticas de la ejecución", s4.run.stats.aplicados_auto >= 1 && s4.run.stats.pendientes >= 2, s4.run.stats);
    await as("admin", "select public.supplier_update_settings(null, false)");

    // =================== H. Catálogo incompleto ===================
    await ageRuns();
    const snap = JSON.stringify(await q("select id, unit_price, available, missing_since from public.supplier_products order by id"));
    const nPend = (await one("select count(*)::int n from public.supplier_price_changes")).n;
    const missingOne = pages.map((h) => H.removeProduct(h, SP.Y008));
    const s5 = await sync(missingOne);
    check("falta un producto y el mayorista sigue declarando 108 → incompleto", !s5.cat.complete && s5.run.status === "incompleto", s5.cat.error);
    check("…no cambia la foto del catálogo ni crea propuestas",
      JSON.stringify(await q("select id, unit_price, available, missing_since from public.supplier_products order by id")) === snap
      && (await one("select count(*)::int n from public.supplier_price_changes")).n === nPend);
    await ageRuns();
    const changed = pages.map((h, i) => (i === 2 ? H.setDeclared(h, 109) : h));
    const s6 = await sync(changed);
    check("el total declarado cambia durante la lectura → incompleto", s6.run.status === "incompleto" && /cambió durante/.test(s6.run.message), s6.run.message);
    await ageRuns();
    const b7 = await as("service", "select public.supplier_sync_begin('cron') r");
    const short = s1.cat.products.slice(0, 107);
    const f7 = await as("service", "select public.supplier_sync_finish($1, $2::jsonb) r", [b7.val.run_id, JSON.stringify({ declared: 108, products: short })]);
    check("la base también rechaza un catálogo incompleto (107 de 108)", f7.ok && f7.val.status === "incompleto");
    await ageRuns();
    const b8 = await as("service", "select public.supplier_sync_begin('cron') r");
    const dup = [...s1.cat.products.slice(0, 107), s1.cat.products[0]];
    const f8 = await as("service", "select public.supplier_sync_finish($1, $2::jsonb) r", [b8.val.run_id, JSON.stringify({ declared: 108, products: dup })]);
    check("…y uno con productos repetidos", f8.ok && f8.val.status === "incompleto");
    await ageRuns();
    const b9 = await as("service", "select public.supplier_sync_begin('cron') r");
    const evil = s1.cat.products.map((p, i) => (i === 0 ? { ...p, url: "https://otro-sitio.com/x" } : p));
    const f9 = await as("service", "select public.supplier_sync_finish($1, $2::jsonb) r", [b9.val.run_id, JSON.stringify({ declared: 108, products: evil })]);
    check("…y uno con una URL que no es del mayorista", f9.ok && f9.val.status === "incompleto");

    // =================== I. Fallos de conexión ===================
    await ageRuns();
    const s10 = await sync(pages, { fetchOpts: { fail: (u) => /page\/4\//.test(u) } });
    check("se corta la conexión en la página 4 → incompleto, sin cambios", s10.run.status === "incompleto" && /conexión/.test(s10.run.message), s10.run.message);
    await ageRuns();
    const robotsNo = { robots: "User-agent: *\nDisallow: /yerba-mate/\n" };
    const s11 = await sync(pages, { fetchOpts: robotsNo });
    check("robots.txt prohíbe el catálogo → no se pide ninguna página", s11.run.status === "incompleto" && s11.log.length === 1 && /robots/.test(s11.run.message), s11.log);
    await ageRuns();
    let hits = 0;
    const flaky = { fail: null };
    const s12log = [];
    const flakyFetch = async (url) => {
      s12log.push(url);
      if (/page\/2\//.test(url) && hits++ < 1) return new Response("error", { status: 503 });
      return H.supplierFetch({ pages, robots: fx.robots })(url);
    };
    const cat12 = await fetchCatalog({ fetchImpl: flakyFetch, sleep: async () => {} });
    check("un 503 aislado se reintenta una vez y la lectura sigue completa", cat12.complete && s12log.filter((u) => /page\/2\//.test(u)).length === 2, cat12.error);
    const cat13 = await fetchCatalog({ fetchImpl: async (u) => (/page\/3\//.test(u) ? new Response("x", { status: 500 }) : H.supplierFetch({ pages, robots: fx.robots })(u)), sleep: async () => {} });
    check("un 500 persistente → incompleto", !cat13.complete && /500/.test(cat13.error));
    let t = 0;
    const cat14 = await fetchCatalog({ fetchImpl: H.supplierFetch({ pages, robots: fx.robots }), sleep: async () => {}, now: () => (t += 30000), budgetMs: 100000 });
    check("si se agota el tiempo → incompleto", !cat14.complete && /tiempo/.test(cat14.error));
    const delays = [];
    await fetchCatalog({ fetchImpl: H.supplierFetch({ pages, robots: fx.robots }), sleep: async (ms) => delays.push(ms) });
    check("pausa de 2 s entre pedidos", delays.length >= 9 && delays.every((d) => d >= 2000), delays);
    const delays2 = [];
    await fetchCatalog({ fetchImpl: H.supplierFetch({ pages, robots: "User-agent: *\nCrawl-delay: 5\n" }), sleep: async (ms) => delays2.push(ms) });
    check("respeta Crawl-delay del robots.txt (5 s)", delays2.every((d) => d >= 5000), delays2);

    // =================== J. Desaparece un producto vinculado ===================
    await ageRuns();
    const r76before = await current(V.reiPremium1kg);
    // Hay una propuesta pendiente para 76 antes de que desaparezca.
    pages = pages.map((h) => H.setPrice(h, SP.Y013, Math.round(supPrice(s1.cat, SP.Y013) * 1.08)));
    await sync(pages);
    check("(previo) propuesta pendiente para Rei Verde Premium 1 kg", !!(await pending(V.reiPremium1kg)));
    await ageRuns();
    const gone = pages.map((h) => H.setDeclared(H.removeProduct(h, SP.Y013), 107));
    const s15 = await sync(gone);
    const alert = s15.run.stats.alertas.find((a) => Number(a.variant_id) === V.reiPremium1kg);
    check("desaparece Y013 (vinculado): la consulta es válida (107 de 107)", s15.run.status === "ok", s15.run.message);
    check("…alerta «desapareció»", alert?.tipo === "desaparecio", s15.run.stats.alertas);
    check("…se conserva el precio y el costo de Povmatero", JSON.stringify(await current(V.reiPremium1kg)) === JSON.stringify(r76before));
    check("…la propuesta pendiente deja de valer", !(await pending(V.reiPremium1kg)));
    await ageRuns();
    await sync(pages);
    const back = await one("select missing_since from public.supplier_products where id = $1", [SP.Y013]);
    check("cuando vuelve a aparecer, se quita la marca y vuelve la propuesta", back.missing_since === null && !!(await pending(V.reiPremium1kg)));

    // =================== K. Producto nuevo del mayorista ===================
    await ageRuns();
    const NEW_ID = 999000001;
    const withNew = pages.map((h) => H.setDeclared(h.includes(`product-item-${SP.Y020}"`) ? H.addProduct(h, SP.Y020, { id: NEW_ID, sku: "Y999", name: "Yerba Nueva Prueba 1 kg", price: 9000 }) : h, 109));
    const s16 = await sync(withNew);
    const np = await one("select * from public.supplier_products where id = $1", [NEW_ID]);
    check("producto nuevo: se agrega sin vincular (109 de 109)", s16.run.status === "ok" && np && num(np.unit_price) === 9000 && np.grams === 1000 && s16.run.stats.nuevos === 1, s16.run.message ?? s16.run.stats);
    check("…y no se vincula solo", !(await one("select 1 x from public.supplier_links where supplier_product_id = $1", [NEW_ID])));

    // =================== L. Precios inválidos ===================
    await ageRuns();
    const zero = withNew.map((h) => H.setPrice(h, SP.Y020, 0));
    const s17 = await sync(zero);
    const z = await one("select unit_price, raw_price from public.supplier_products where id = $1", [SP.Y020]);
    check("precio $0 publicado → se guarda como inválido", s17.run.status === "ok" && z.unit_price === null && z.raw_price === "0", z);
    check("…no se propone nada para Sara Tradicional 1 kg y hay alerta", !(await pending(V.saraTrad1kg)) && s17.run.stats.alertas.some((a) => a.tipo === "precio_invalido" && Number(a.variant_id) === V.saraTrad1kg));
    await ageRuns();
    const bx = await as("service", "select public.supplier_sync_begin('cron') r");
    const weird = s16.cat.products.map((p) => (p.id === SP.Y020 ? { ...p, unit_price: -5 } : p.id === SP.Y009 ? { ...p, unit_price: "abc" } : p.id === SP.Y008 ? { ...p, unit_price: null } : p));
    const fx2 = await as("service", "select public.supplier_sync_finish($1, $2::jsonb) r", [bx.val.run_id, JSON.stringify({ declared: 109, products: weird })]);
    const inval = await q("select id, unit_price from public.supplier_products where id = any($1)", [[SP.Y020, SP.Y009, SP.Y008]]);
    check("negativos, texto o null nunca se guardan como precio", fx2.ok && inval.every((r) => r.unit_price === null), inval);
    const nInvalidProps = await q("select variant_id from public.supplier_price_changes where status = 'pendiente' and variant_id = any($1)", [[V.saraTrad1kg, V.reiTrad500, V.reiTrad1kg]]);
    check("…ni generan propuestas", nInvalidProps.length === 0, nInvalidProps);
    const bad = await as("postgres", "update public.supplier_price_changes set new_cost = 0 where id = (select min(id) from public.supplier_price_changes)");
    check("la base rechaza un costo 0 en una propuesta (restricción)", !bad.ok);

    // =================== M. Conflicto: cambio manual después de la consulta ===================
    await ageRuns();
    const tradUp = Math.round(supPrice(s1.cat, SP.Y008) * 1.05);
    pages = withNew.map((h) => H.setPrice(h, SP.Y008, tradUp));
    await sync(pages);
    const pc = await pending(V.reiTrad1kg);
    // Alguien edita el costo a mano (edición rápida o importador) antes de aprobar.
    const manualEdit = await as("admin", "update public.variant_costs set cost = 7777 where variant_id = $1", [V.reiTrad1kg]);
    check("(previo) el admin puede editar el costo a mano como siempre", manualEdit.ok);
    const rc = await apply([Number(pc.id)]);
    const cc = await current(V.reiTrad1kg);
    check("al aprobar se detecta el conflicto y no se pisa el cambio manual", rc.val[0].result === "conflicto" && cc.cost === 7777, { rc: rc.val, cc });
    const pcRow = await one("select status, detail from public.supplier_price_changes where id = $1", [pc.id]);
    check("…queda registrado como «conflicto» con el detalle", pcRow.status === "conflicto" && /Cambió después/.test(pcRow.detail));
    // Una excepción no frena a las demás: lote con un conflicto + uno válido.
    await root.query("update public.variant_costs set cost = $2 where variant_id = $1", [V.reiTrad1kg, num(pc.old_cost)]);
    await ageRuns();
    pages = pages.map((h) => H.setPrice(H.setPrice(h, SP.Y008, tradUp + 10), SP.Y004, small + 10));
    await sync(pages);
    const pa = await pending(V.reiTrad1kg), pb = await pending(V.serena1kg);
    await root.query("update public.product_variants set price = price + 50 where id = $1", [V.reiTrad1kg]);
    const mixed = await apply([Number(pa.id), Number(pb.id)]);
    check("lote con un conflicto: el otro se aplica igual", mixed.val.find((x) => x.id == pa.id).result === "conflicto" && mixed.val.find((x) => x.id == pb.id).result === "aplicado", mixed.val);

    // =================== N. Revertir ===================
    const lastSerena = await one("select * from public.supplier_price_changes where variant_id = $1 and status = 'aplicado' order by id desc limit 1", [V.serena1kg]);
    const rv = await as("admin", "select public.supplier_revert_change($1) r", [lastSerena.id]);
    const sv = await current(V.serena1kg);
    check("revertir restaura costo y precio anteriores", rv.val.result === "revertido" && sv.cost === num(lastSerena.old_cost) && sv.price === num(lastSerena.old_price), { rv: rv.val, sv });
    const rv2 = await as("admin", "select public.supplier_revert_change($1) r", [lastSerena.id]);
    check("no se puede revertir dos veces", rv2.val.result === "omitido");
    const upApplied = await one("select * from public.supplier_price_changes where variant_id = $1 and status = 'aplicado' order by id desc limit 1", [V.canariasTrad1kg]);
    await as("admin", "update public.product_variants set price = 99950 where id = $1", [V.canariasTrad1kg]);
    const rv3 = await as("admin", "select public.supplier_revert_change($1) r", [upApplied.id]);
    const cv3 = await current(V.canariasTrad1kg);
    check("revertir después de un cambio manual → conflicto, no se pisa", rv3.val.result === "conflicto" && cv3.price === 99950, rv3.val);
    const ncApplied = await one("select * from public.supplier_price_changes where variant_id = $1 and status = 'aplicado' order by id desc limit 1", [H.NO_COST_VARIANT]);
    const rv4 = await as("admin", "select public.supplier_revert_change($1) r", [ncApplied.id]);
    const nc4 = await current(H.NO_COST_VARIANT);
    check("revertir una que no tenía costo: vuelve a «sin costo» y al precio anterior", rv4.val.result === "revertido" && nc4.cost === null && nc4.price === num(ncApplied.old_price), nc4);

    // =================== O. Ejecuciones simultáneas ===================
    await ageRuns();
    const begins = await Promise.all([0, 1, 2, 3].map(() => as("admin", "select public.supplier_sync_begin('manual') r")));
    const started = begins.filter((b) => b.ok && b.val.run_id);
    check("4 «consultar ahora» a la vez → una sola ejecución", started.length === 1 && begins.filter((b) => b.ok && b.val.skip).length === 3, begins.map((b) => b.val ?? b.message));
    const again = await as("admin", "select public.supplier_sync_begin('manual') r");
    check("mientras corre, otra queda rechazada («en curso»)", again.val.skip === "en_curso");
    await as("service", "select public.supplier_sync_fail($1, 'prueba', '{}'::jsonb)", [started[0].val.run_id]);
    const soon = await as("admin", "select public.supplier_sync_begin('manual') r");
    check("manual: como mucho una cada 2 minutos", soon.val.skip === "muy_seguido");
    await ageRuns();
    const c1 = await as("service", "select public.supplier_sync_begin('cron') r");
    await as("service", "select public.supplier_sync_finish($1, $2::jsonb)", [c1.val.run_id, JSON.stringify({ declared: 109, products: (await fetchCatalog({ fetchImpl: H.supplierFetch({ pages, robots: fx.robots }), sleep: async () => {} })).products })]);
    await root.query("update public.supplier_sync_runs set started_at = now() - interval '5 minutes' where id = $1", [c1.val.run_id]);
    const c2 = await as("service", "select public.supplier_sync_begin('cron') r");
    check("la tarea diaria no corre dos veces el mismo día", c2.val.skip === "ya_corrio_hoy", c2.val);
    await ageRuns();
    const hung = await as("service", "select public.supplier_sync_begin('cron') r");
    await root.query("update public.supplier_sync_runs set started_at = now() - interval '11 minutes' where id = $1", [hung.val.run_id]);
    const afterHung = await as("admin", "select public.supplier_sync_begin('manual') r");
    const hungRow = await one("select status from public.supplier_sync_runs where id = $1", [hung.val.run_id]);
    check("una ejecución colgada (> 10 min) se cierra sola y no bloquea", hungRow.status === "error" && afterHung.val.run_id > 0, { hungRow, afterHung: afterHung.val });
    await as("service", "select public.supplier_sync_fail($1, 'prueba', '{}'::jsonb)", [afterHung.val.run_id]);
    // Dos admins aprueban lo mismo a la vez.
    await ageRuns();
    pages = pages.map((h) => H.setPrice(h, SP.Y009, Math.round(supPrice(s1.cat, SP.Y009) * 1.03)));
    await sync(pages);
    const race = await pending(V.reiTrad500);
    const moves0 = await one("select count(*)::int n from public.supplier_price_changes where variant_id = $1 and status = 'aplicado'", [V.reiTrad500]);
    const racers = await Promise.all([0, 1, 2].map(() => apply([Number(race.id)])));
    const results = racers.map((r) => r.val?.[0]?.result);
    check("3 aprobaciones simultáneas de la misma propuesta → se aplica una vez", results.filter((x) => x === "aplicado").length === 1 && results.filter((x) => x === "omitido").length === 2, results);
    check("…y queda un solo registro aplicado", (await one("select count(*)::int n from public.supplier_price_changes where variant_id = $1 and status = 'aplicado'", [V.reiTrad500])).n === moves0.n + 1);
    // Consulta y aprobación a la vez: no se pisan.
    await ageRuns();
    pages = pages.map((h) => H.setPrice(h, SP.Y002, down + 100));
    const both = await Promise.all([sync(pages), apply((await q("select id from public.supplier_price_changes where status = 'pendiente' and not ('variacion_alta' = any(flags)) and not ('agotado' = any(flags))")).map((r) => Number(r.id)))]);
    check("consulta y aprobación simultáneas terminan bien", both[0].run.status === "ok" && both[1].ok, [both[0].run.message, both[1].message]);

    // =================== P. Permisos y seguridad ===================
    const TABLES = ["supplier_sync_settings", "supplier_sync_runs", "supplier_products", "supplier_price_history", "supplier_links", "supplier_price_changes"];
    for (const t of TABLES) {
      const a = await as("anon", `select count(*) from public.${t}`);
      const c = await as("cliente", `select count(*)::int n from public.${t}`);
      check(`${t}: anon sin acceso; un cliente no ve filas`, !a.ok && /permission denied/.test(a.message) && c.ok && c.val === 0, [a.message, c.val]);
    }
    const RPCS = [
      ["supplier_sync_begin", "'manual'"], ["supplier_apply_changes", "array[1]::bigint[]"], ["supplier_reject_changes", "array[1]::bigint[]"],
      ["supplier_revert_change", "1"], ["supplier_link_variant", `${V.saraComp500}, ${NEW_ID}`], ["supplier_exclude_variant", `${V.canariasTrad500}, 'x'`],
      ["supplier_unlink_variant", `${V.canariasTrad500}`], ["supplier_set_product_ignored", `${NEW_ID}, true`], ["supplier_update_settings", "true, true"],
      ["supplier_sync_finish", "1, '{}'::jsonb"], ["supplier_sync_fail", "1, 'x', '{}'::jsonb"],
    ];
    for (const [fn, args] of RPCS) {
      const a = await as("anon", `select public.${fn}(${args})`);
      const c = await as("cliente", `select public.${fn}(${args})`);
      check(`${fn}: anon sin permiso; cliente rechazado`, !a.ok && /permission denied/.test(a.message) && !c.ok && c.code === "42501", [a.message, c.message]);
    }
    for (const [t, sql] of [["supplier_links", "insert into public.supplier_links (variant_id, mode) values (5, 'manual')"],
                            ["supplier_price_changes", "update public.supplier_price_changes set status = 'aplicado'"],
                            ["supplier_products", "update public.supplier_products set unit_price = 1"],
                            ["supplier_sync_settings", "update public.supplier_sync_settings set auto_apply = true"]]) {
      const r = await as("admin", sql);
      check(`${t}: ni un admin escribe directo (solo por funciones auditadas)`, !r.ok && /permission denied/.test(r.message), r.message);
    }
    const cronAsAdmin = await as("admin", "select public.supplier_sync_begin('cron')");
    check("un admin no puede hacerse pasar por la tarea programada", !cronAsAdmin.ok && cronAsAdmin.code === "22023");
    const yp = await as("cliente", "select private.yerba_price(100)");
    check("las funciones internas no son accesibles", !yp.ok);
    const costs = await as("cliente", "select count(*)::int n from public.variant_costs");
    check("los costos siguen ocultos para clientes", !costs.ok || costs.val === 0);

    // =================== Q. Vincular, excluir, ignorar ===================
    const cat = (await one("select id from public.categories where slug = 'yerbas'")).id;
    const np2 = await one("insert into public.products (category_id, slug, name, is_active) values ($1, 'yerba-nueva', 'Yerba Nueva', true) returning id", [cat]);
    const nv = await one("insert into public.product_variants (product_id, name, price) values ($1, '1kg', 10800) returning id", [np2.id]);
    await root.query("insert into public.variant_costs (variant_id, cost) values ($1, 8999)", [nv.id]);
    const lk = await as("admin", "select public.supplier_link_variant($1, $2) r", [nv.id, NEW_ID]);
    const nvProp = await pending(Number(nv.id));
    check("vincular una presentación nueva crea su propuesta al instante", lk.ok && nvProp && num(nvProp.new_cost) === 9000 && num(nvProp.new_price) === yerbaPrice(9000), lk.message ?? nvProp);
    const dupLink = await as("admin", "select public.supplier_link_variant($1, $2)", [V.saraComp500, NEW_ID]);
    check("un producto del mayorista no se vincula a dos presentaciones", !dupLink.ok && /ya está vinculado/.test(dupLink.message));
    const mateLink = await as("admin", "select public.supplier_link_variant($1, $2)", [H.MATE_VARIANT, 350694135]);
    check("no se puede vincular un mate", !mateLink.ok && /yerba/.test(mateLink.message));
    const lata = await one("select id from public.supplier_products where kind = 'accesorio' limit 1");
    const lataLink = await as("admin", "select public.supplier_link_variant($1, $2)", [V.saraComp500, lata.id]);
    check("no se puede vincular un accesorio del mayorista", !lataLink.ok && /no es una yerba/.test(lataLink.message));
    const ex = await as("admin", "select public.supplier_exclude_variant($1, 'precio propio')", [Number(nv.id)]);
    check("excluir una presentación: queda manual y su propuesta deja de valer", ex.ok && !(await pending(Number(nv.id))) && (await one("select mode from public.supplier_links where variant_id = $1", [nv.id])).mode === "manual");
    await ageRuns();
    await sync(pages.map((h) => H.setPrice(h, NEW_ID, 9100)));
    check("…y la consulta siguiente no la toca", !(await pending(Number(nv.id))) && (await current(Number(nv.id))).cost === 8999);
    const ign = await as("admin", "select public.supplier_set_product_ignored($1, true)", [lata.id]);
    check("marcar un producto del mayorista como «no lo vendemos»", ign.ok && (await one("select ignored from public.supplier_products where id = $1", [lata.id])).ignored === true);
    const ignLinked = await as("admin", "select public.supplier_set_product_ignored($1, true)", [SP.Y001]);
    check("no se puede ignorar uno vinculado", !ignLinked.ok);
    const ul = await as("admin", "select public.supplier_unlink_variant($1)", [Number(nv.id)]);
    check("quitar vinculación/exclusión", ul.ok && !(await one("select 1 x from public.supplier_links where variant_id = $1", [nv.id])));

    // =================== R. Configuración ===================
    await ageRuns();
    await as("admin", "select public.supplier_update_settings(false, false)");
    const off = await as("service", "select public.supplier_sync_begin('cron') r");
    check("consulta automática desactivada → la tarea diaria no consulta", off.val.skip === "desactivada");
    const manualOk = await as("admin", "select public.supplier_sync_begin('manual') r");
    check("…pero «consultar ahora» sigue funcionando", manualOk.val.run_id > 0);
    await as("service", "select public.supplier_sync_fail($1, 'prueba', '{}'::jsonb)", [manualOk.val.run_id]);
    const st = await one("select auto_fetch, auto_apply, updated_by from public.supplier_sync_settings");
    check("la configuración registra quién la cambió", st.auto_fetch === false && st.auto_apply === false && st.updated_by === H.USERS.admin.id);
    const def = (await root.query("select column_default from information_schema.columns where table_name = 'supplier_sync_settings' and column_name = 'auto_apply'")).rows[0];
    check("la aplicación automática nace desactivada", def.column_default === "false");

    // =================== S. Importador de precios existente ===================
    const imp1 = await as("admin", "insert into public.product_internal (product_id, base_cost) values (5000, 21000) on conflict (product_id) do update set base_cost = excluded.base_cost");
    const imp2 = await as("admin", "update public.products set base_price = 31000 where id = 5000");
    const mateNow = await current(H.MATE_VARIANT);
    check("importador (costo y precio generales) sigue funcionando igual", imp1.ok && imp2.ok && mateNow.cost === 21000 && mateNow.price === 31000, [imp1.message, imp2.message, mateNow]);
    const imp3 = await as("admin", "insert into public.variant_internal (variant_id, sku) values ($1, 'T-1') on conflict (variant_id) do update set sku = excluded.sku", [V.canariasTrad500]);
    const imp4 = await as("admin", "update public.variant_costs set cost = cost + 1 where variant_id = $1", [V.canariasTrad500]);
    check("importador por SKU de presentación sigue funcionando", imp3.ok && imp4.ok, [imp3.message, imp4.message]);
  } catch (e) {
    fail++;
    console.error("FALLA inesperada:", e);
  } finally {
    await db.stop();
  }
  console.log(`\n${ok} OK · ${fail} falla(s)`);
  process.exitCode = fail ? 1 : 0;
})();
