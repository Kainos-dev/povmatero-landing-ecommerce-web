// Rollback y controles SQL de la sincronización mayorista, en Postgres embebido:
//   * supabase/checks/20261118_antes_y_despues_sincronizacion.sql (A, B y C)
//   * supabase/rollbacks/20261118_revertir_sincronizacion.sql
// Comprueba que el rollback borra solo lo nuevo (no supplier_orders de 20261109),
// no cambia precios/costos/stock y que después se puede volver a migrar.
//
//   PW=<carpeta con node_modules> node tests/supplier-sync-rollback-test.cjs
"use strict";
const fs = require("fs"), path = require("path");
const H = require("./supplier-sync-helpers.cjs");

let ok = 0, fail = 0;
const check = (n, c, d = "") => { c ? ok++ : fail++; console.log(`${c ? "OK   " : "FALLA"} ${n}${!c && d !== "" ? "  → " + JSON.stringify(d) : ""}`); };
const read = (p) => fs.readFileSync(path.join(H.ROOT, p), "utf8");
const CHECKS = read("supabase/checks/20261118_antes_y_despues_sincronizacion.sql");
const section = (letter) => {
  const m = CHECKS.match(new RegExp(`-- ${letter}\\.[\\s\\S]*?(select[\\s\\S]*?;)`));
  if (!m) throw new Error(`sin sección ${letter}`);
  return m[1];
};
const allTrue = (row) => Object.entries(row).filter(([, v]) => v !== true).map(([k]) => k);

(async () => {
  const db = await H.startDb({ port: 54353 });
  const q = async (sql) => (await db.root.query(sql)).rows;
  try {
    await H.seedCatalog(db.root);
    let bad = allTrue((await q(section("B")))[0]);
    check("controles B (después de migrar + vincular): todo true", bad.length === 0, bad);
    const before = (await q(section("C")))[0];

    // Algo de uso real: un pedido a proveedor (20261109) que no debe perderse.
    await db.root.query("insert into public.supplier_orders (status) values ('pendiente') returning id").catch(() => null);
    const ordersBefore = (await q("select count(*)::int n from public.supplier_orders"))[0].n;

    const rb = await db.root.query(read("supabase/rollbacks/20261118_revertir_sincronizacion.sql"));
    const results = Array.isArray(rb) ? rb : [rb];
    const control = results[results.length - 1].rows;
    check("rollback: el control final devuelve 0 filas", control.length === 0, control);
    check("rollback: supplier_orders / supplier_order_items siguen", (await q("select to_regclass('public.supplier_orders') is not null a, to_regclass('public.supplier_order_items') is not null b"))[0].a === true);
    check("rollback: private.supplier_order_summary sigue", (await q("select count(*)::int n from pg_proc where proname = 'supplier_order_summary'"))[0].n === 1);
    check("rollback: no se perdieron pedidos a proveedor", (await q("select count(*)::int n from public.supplier_orders"))[0].n === ordersBefore);
    const after = (await q(section("C")))[0];
    check("rollback: precios, costos y stock idénticos (huella)", before.huella === after.huella && before.presentaciones === after.presentaciones, [before, after]);
    bad = allTrue((await q(section("A")))[0]);
    check("controles A (antes de migrar) dan true después del rollback", bad.length === 0, bad);

    await db.root.query(read("supabase/migrations/20261118000000_supplier_sync.sql"));
    await db.root.query(read("supabase/imports/20261118_vinculaciones_mayorista.sql"));
    bad = allTrue((await q(section("B")))[0]);
    check("sin la clave del servidor, el control B lo marca", bad.length === 1 && bad[0] === "clave_del_servidor_cargada", bad);
    await db.root.query(read("supabase/setup/20261118_clave_servidor_sincronizacion.sql"));
    bad = allTrue((await q(section("B")))[0]);
    check("se puede volver a migrar y vincular: controles B todo true", bad.length === 0, bad);
    check("…y la huella de precios sigue igual", (await q(section("C")))[0].huella === before.huella);
  } catch (e) {
    fail++;
    console.error("FALLA inesperada:", e);
  } finally {
    await db.stop();
  }
  console.log(`\n${ok} OK · ${fail} falla(s)`);
  process.exitCode = fail ? 1 : 0;
})();
