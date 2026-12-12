// Migración 20261212 (costo de reposición, disponibilidad y costos congelados) en la BASE.
//   PW=<carpeta con node_modules> node tests/replenishment-db-test.cjs
"use strict";
const fs = require("fs"), path = require("path");
const H = require("./supplier-sync-helpers.cjs");
const { seedDemo, runSync } = require("./replenishment-demo.cjs");
let ok = 0, fail = 0;
const check = (n, c, d = "") => { c ? ok++ : fail++; console.log(`${c ? "OK   " : "FALLA"} ${n}${!c && d !== "" ? "  → " + JSON.stringify(d) : ""}`); };
const read = (f) => fs.readFileSync(path.join(H.ROOT, f), "utf8");
const CHECKS = read("supabase/checks/20261212_antes_y_despues_reposicion.sql").replace(/\r/g, "");
const section = (k) => { const s = CHECKS.slice(CHECKS.indexOf(`-- ${k}. `)); const i = s.indexOf(";\n"); return s.slice(0, i + 1); };
const notTrue = (row) => Object.entries(row).filter(([, v]) => v !== true);

(async () => {
  const db = await H.startDb({ port: 54364 });
  const { root, as } = db;
  const one = async (sql, p) => (await root.query(sql, p)).rows[0];
  const rep = async (user = "admin", opts) => as(user, "select public.admin_yerba_replenishment() r", [], opts);
  const items = async () => new Map((await rep()).val.items.map((i) => [Number(i.variant_id), i]));
  const snapshot = async () => JSON.stringify(await one(`select
      (select json_agg(v order by v.id) from (select id, price, stock, name from public.product_variants) v) v,
      (select json_agg(c order by c.variant_id) from (select variant_id, cost from public.variant_costs) c) c,
      (select json_agg(s) from public.supplier_sync_settings s) s,
      (select count(*) from public.inventory_movements) m`));
  try {
    await H.seedCatalog(root);
    let r = await rep();
    check("sin consultas: no hay fecha y figura desactualizado", r.ok && r.val.checked_at === null && r.val.stale === true, r.message);
    let m = await items();
    check("sin consultas: vinculada → sin_datos, costo manual registrado", m.get(6).availability === "sin_datos" && m.get(6).source === "manual" && m.get(6).cost > 0, m.get(6));
    check("vinculada sin ningún costo conocido → null (no cero)", m.get(H.NO_COST_VARIANT).cost === null && m.get(H.NO_COST_VARIANT).source === null, m.get(H.NO_COST_VARIANT));

    const d = await seedDemo(db);
    r = await rep(); m = await items();
    check("con consulta reciente: fecha y no desactualizado", r.val.checked_at && r.val.stale === false);
    check("precio vigente del mayorista", m.get(6).cost === d.price2 && m.get(6).source === "mayorista" && m.get(6).availability === "disponible", m.get(6));
    check("rebajada: usa el precio rebajado vigente, no el tachado", m.get(5).cost === 4780 && m.get(5).source === "mayorista", m.get(5));
    check("agotada con precio válido: conserva el precio como referencia", m.get(99).availability === "agotado" && m.get(99).source === "mayorista" && m.get(99).cost > 0, m.get(99));
    check("ya no aparece: último precio conocido, sin datos de disponibilidad", m.get(70).cost === d.baldo500 && m.get(70).source === "ultimo" && m.get(70).availability === "sin_datos" && m.get(70).missing_since, m.get(70));
    check("precio inválido: último precio válido del historial", m.get(73).cost === d.rei500 && m.get(73).source === "ultimo", m.get(73));
    check("excluida: costo manual y sin vínculo", m.get(86).cost === 5100 && m.get(86).source === "manual" && m.get(86).availability === "sin_vinculo", m.get(86));
    check("sin vincular y sin costo: null", m.get(d.extra.noCost).cost === null && m.get(d.extra.noCost).availability === "sin_vinculo");
    check("solo yerbas (ningún mate)", !m.has(H.MATE_VARIANT) && m.size === Number((await one("select count(*) n from public.product_variants v join public.products p on p.id = v.product_id join public.categories c on c.id = p.category_id where c.slug = 'yerbas'")).n));

    await root.query("update public.variant_costs set cost = 5300 where variant_id = 86");
    check("cambiar un costo manual se refleja al instante", (await items()).get(86).cost === 5300);
    await root.query("update public.variant_costs set cost = 0 where variant_id = 86");
    check("un costo manual en 0 cuenta como desconocido", (await items()).get(86).cost === null);
    await root.query("update public.variant_costs set cost = 5100 where variant_id = 86");

    // Permisos
    for (const [u, re] of [["cliente", /Solo administradores/], ["anon", /permission denied/], ["service", /permission denied|Solo administradores/]]) {
      const x = await rep(u);
      check(`${u}: no puede leer costos ni disponibilidad`, !x.ok && re.test(x.message), x.message ?? x.val);
    }
    check("la función interna no se llama desde la API", !(await as("admin", "select * from private.replenishment_costs()")).ok);
    check("un cliente no lee líneas de pedidos a proveedor", (await as("cliente", "select * from public.supplier_order_items")).rows?.length === 0);
    const w = await as("admin", "update public.supplier_order_items set unit_cost = 1");
    check("nadie reescribe un costo guardado desde la API (ni un admin)", !w.ok && /permission denied/.test(w.message), w.message);

    // Costos congelados
    const line = (o, v) => one("select unit_cost::float c, cost_source s, quantity q from public.supplier_order_items where supplier_order_id = $1 and variant_id = $2", [o, v]);
    const s6 = await line(d.savedOrder, 6);
    check("pedido guardado: conserva el precio de ese momento aunque después subió", s6.c === d.price1 && d.price2 > d.price1 && s6.s === "mayorista", s6);
    check("pedido guardado: costo manual marcado como manual", ((x) => x.c === 5100 && x.s === "manual")(await line(d.savedOrder, 86)));
    check("pedido guardado: costo desconocido queda vacío", ((x) => x.c === null && x.s === null)(await line(d.savedOrder, d.extra.noCost)));
    check("pedido anterior a la migración: sigue sin costo", (await line(d.oldOrder, 6)).c === null);
    const before = await snapshot();
    const key = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const body = JSON.stringify([{ variant_id: 6, quantity: 3, unit_cost: 1 }, { variant_id: 99, quantity: 2 }, { variant_id: H.MATE_VARIANT, quantity: 1 }]);
    const c1 = await as("admin", "select public.admin_create_supplier_order($1::jsonb, '', '', $2) r", [body, key]);
    check("el costo lo pone la base: se ignora el que mande el panel", c1.ok && c1.val.items.find((i) => i.variant_id === 6).unit_cost === d.price2, c1.val ?? c1.message);
    check("una agotada se puede pedir igual, con su costo", c1.val.items.find((i) => i.variant_id === 99).unit_cost > 0);
    check("una presentación que no es yerba usa su costo registrado", ((x) => x.unit_cost === 20000 && x.cost_source === "manual")(c1.val.items.find((i) => i.variant_id === H.MATE_VARIANT)));
    check("guardar un pedido no cambia precios, costos, stock ni sincronización", before === await snapshot());
    await root.query("update public.supplier_products set unit_price = unit_price + 1000 where id = $1", [d.sp.trad1kg]);
    const c2 = await as("admin", "select public.admin_create_supplier_order($1::jsonb, '', '', $2) r", [body, key]);
    check("reintento con la misma clave: mismo pedido y mismo costo", c2.val.repeated === true && c2.val.id === c1.val.id && c2.val.items.find((i) => i.variant_id === 6).unit_cost === d.price2);
    await root.query("update public.supplier_products set unit_price = unit_price - 1000 where id = $1", [d.sp.trad1kg]);
    const rec = await as("admin", "select public.admin_receive_supplier_order($1, $2::jsonb) r", [c1.val.id, JSON.stringify([{ variant_id: 6, quantity: 2 }])]);
    check("recibir con variaciones: suma stock y conserva cantidades y costos", rec.ok && ((x) => x.quantity === 3 && x.received_quantity === 2 && x.unit_cost === d.price2)(rec.val.items.find((i) => i.variant_id === 6)), rec.message ?? rec.val);
    const cancel = await as("admin", "select public.admin_cancel_supplier_order($1) r", [d.savedOrder]);
    check("cancelar conserva el costo registrado", cancel.ok && (await line(d.savedOrder, 6)).c === d.price1);
    check("un cliente no puede crear pedidos a proveedor", !(await as("cliente", "select public.admin_create_supplier_order($1::jsonb)", [body])).ok);

    // Desactualizado
    await root.query("update public.supplier_sync_runs set started_at = started_at - interval '37 hours'");
    check("más de 36 horas sin consulta completa → desactualizado", (await rep()).val.stale === true);
    await root.query("insert into public.supplier_sync_runs (trigger, status, finished_at) values ('cron', 'error', now())");
    check("una consulta fallida no cuenta como actualización", (await rep()).val.stale === true);
    await root.query("delete from public.supplier_sync_runs where status = 'error'");
    await runSync(db, d.pages, d.robots);
    check("una consulta completa nueva lo vuelve a actualizar", (await rep()).val.stale === false);

    // Valor de reposición y controles SQL
    const D = await one(section("D"));
    const exp = await one(`select sum(v.stock * coalesce(sp.unit_price, (select unit_price from public.supplier_price_history h where h.supplier_product_id = sp.id and unit_price is not null order by id desc limit 1), nullif(c.cost, 0))) x
       from public.product_variants v join public.products p on p.id = v.product_id join public.categories k on k.id = p.category_id and k.slug = 'yerbas'
       left join public.supplier_links l on l.variant_id = v.id and l.mode = 'sync' left join public.supplier_products sp on sp.id = l.supplier_product_id left join public.variant_costs c on c.variant_id = v.id where v.is_active and v.track_stock`);
    check("control D: valor de reposición coincide con la cuenta hecha aparte", Number(D.valor_de_reposicion_de_yerbas) === Number(exp.x) && Number(exp.x) > 0, [D, exp]);
    check("control D: avisa la que tiene stock sin costo", Number(D.con_stock_sin_costo) === 1, D);

    // Rollback y reaplicación (con las filas con costo borradas el control B da todo true)
    const foto = JSON.stringify(await one(section("C")));
    await root.query(read("supabase/rollbacks/20261212_revertir_reposicion.sql"));
    check("rollback: controles A todo true", notTrue(await one(section("A"))).length === 0, await one(section("A")));
    check("rollback: pedidos, precios, costos y stock idénticos", JSON.stringify(await one(section("C"))) === foto);
    const o = await as("admin", "select public.admin_create_supplier_order($1::jsonb) r", [body]);
    check("rollback: los pedidos a proveedor siguen funcionando", o.ok && !("unit_cost" in o.val.items[0]), o.message);
    const foto2 = JSON.stringify(await one(section("C")));
    await root.query(read("supabase/migrations/20261212000000_supplier_replenishment.sql"));
    check("migrar de nuevo: controles B todo true", notTrue(await one(section("B"))).length === 0, notTrue(await one(section("B"))));
    check("migrar: las tres huellas del control C no cambian", JSON.stringify(await one(section("C"))) === foto2);
  } catch (e) { fail++; console.error("FALLA inesperada:", e); } finally { await db.stop(); }
  console.log(`\n${ok} OK · ${fail} falla(s)`);
  process.exitCode = fail ? 1 : 0;
})();
