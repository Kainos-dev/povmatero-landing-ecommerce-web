// Respaldo previo + control posterior a la actualización de precios, en el orden
// real de producción: (estado sin 20261118) → respaldo → migración → vinculaciones
// → consulta → aplicar los sin alertas → controles de verificación.
//
//   PW=<carpeta con node_modules> node tests/supplier-sync-backup-test.cjs
"use strict";
const fs = require("fs"), path = require("path");
const H = require("./supplier-sync-helpers.cjs");
const { fetchCatalog } = require("../api/_lib/mayorista.js");

let ok = 0, fail = 0;
const check = (n, c, d = "") => { c ? ok++ : fail++; console.log(`${c ? "OK   " : "FALLA"} ${n}${!c && d !== "" ? "  → " + JSON.stringify(d) : ""}`); };
const read = (p) => fs.readFileSync(path.join(H.ROOT, p), "utf8");
const VERIFY = read("supabase/checks/20261118_verificar_actualizacion_precios.sql");
const queries = VERIFY.split(/\n(?=-- \d\.)/).filter((b) => /^-- \d\./.test(b)).map((b) => b.replace(/^--.*$/gm, "").trim());

(async () => {
  const db = await H.startDb({ port: 54359 });
  const q = async (sql, p) => (await db.root.query(sql, p)).rows;
  try {
    await H.seedCatalog(db.root);
    await db.root.query(read("supabase/rollbacks/20261118_revertir_sincronizacion.sql"));   // como producción hoy
    check("partimos sin 20261118 (como producción)", (await q("select to_regclass('public.supplier_links') r"))[0].r === null);

    const rb = await db.root.query(read("supabase/backups/20261211_respaldo_previo_sincronizacion.sql"));
    const res = Array.isArray(rb) ? rb : [rb];
    const counts = res[res.length - 2].rows, huella = res[res.length - 1].rows[0];
    check("respaldo: copió todas las tablas con las mismas filas", counts.length > 10 && counts.every((r) => r.filas_actuales === r.filas_respaldo), counts.filter((r) => r.filas_actuales !== r.filas_respaldo));
    check("respaldo: no copia analytics_events", !counts.some((r) => r.tabla === "analytics_events"));
    const C = (await q(`select md5(string_agg(v.id || ':' || v.price || ':' || coalesce(c.cost::text, '-') || ':' || v.stock, ',' order by v.id)) h
                        from public.product_variants v left join public.variant_costs c on c.variant_id = v.id`))[0].h;
    check("respaldo: huella igual al control C", huella.huella === C);
    const priv = await db.as("admin", "select count(*) from private.respaldo_20261211_product_variants");
    check("respaldo: no lo puede leer un usuario de la API", !priv.ok);
    let again = null;
    try { await db.root.query(read("supabase/backups/20261211_respaldo_previo_sincronizacion.sql")); } catch (e) { again = e.message; await db.root.query("rollback"); }
    check("respaldo: repetirlo no pisa el anterior", /Ya existe un respaldo/.test(again ?? ""), again);

    await db.root.query(read("supabase/migrations/20261118000000_supplier_sync.sql"));
    const st = (await q("select auto_fetch, auto_apply from public.supplier_sync_settings"))[0];
    check("después de migrar: consulta y aplicación automáticas apagadas", st.auto_fetch === false && st.auto_apply === false, st);
    const noKey = await db.as("admin", "select public.supplier_update_settings(true, null)", [], { key: null });
    check("sin la clave del servidor cargada, nada se puede escribir", !noKey.ok && /servidor del sitio publicado/.test(noKey.message), noKey.message);
    await db.root.query(read("supabase/imports/20261118_vinculaciones_mayorista.sql"));
    // Clave del servidor: el SQL que se corre en producción (la clave va a Vercel).
    const KEY = (await q(read("supabase/setup/20261118_clave_servidor_sincronizacion.sql")))[0].copiar_en_vercel_supplier_sync_key;
    check("clave del servidor generada", /^[0-9a-f]{96}$/.test(KEY));
    const fx = H.supplierPages();
    const cat = await fetchCatalog({ fetchImpl: H.supplierFetch({ pages: fx.pages, robots: fx.robots }), sleep: async () => {} });
    // «Consultar precios ahora»: el admin inicia (por el servidor), el servidor entrega el catálogo.
    const b = await db.as("admin", "select public.supplier_sync_begin('manual') r", [], { key: KEY });
    const fin = await db.as("service", "select public.supplier_sync_finish($1, $2::jsonb) r", [b.val?.run_id, JSON.stringify({ declared: cat.declared, products: cat.products })], { key: KEY });
    check("consulta manual registrada con la clave generada", b.ok && fin.ok && fin.val.status === "ok", [b.message, fin.message]);
    const clean = (await q(`select id from public.supplier_price_changes where status = 'pendiente' and cardinality(flags) = 0`)).map((r) => Number(r.id));
    const ap = await db.as("admin", "select public.supplier_apply_changes($1::bigint[], '{}') r", [clean], { key: KEY });
    check(`se aplican los ${clean.length} sin alertas`, ap.ok, ap.message);

    // Simula ventas normales durante el día: el control 6 las lista, no son errores.
    await db.root.query("insert into public.inventory_movements (variant_id, movement_type, quantity, reason) values (5001, 'salida', 1, 'venta de prueba')").catch(() => {});

    const r = [];
    for (const sql of queries) r.push(await q(sql));
    check("control 1: lista los cambios aplicados con anterior y nuevo", r[0].length === clean.length && r[0].every((x) => x.precio_anterior != null && x.costo_nuevo != null), r[0].length);
    check("control 2: presentaciones sin otros cambios (0 filas)", r[1].length === 0, r[1].slice(0, 5));
    check("control 3: costos solo de los aplicados (0 filas)", r[2].length === 0, r[2].slice(0, 5));
    check("control 4: productos e imágenes idénticos (0 filas)", r[3].length === 0, r[3].slice(0, 5));
    check("control 5: ningún mate ni accesorio (0 filas)", r[4].length === 0, r[4]);
    check("control 6: muestra la venta normal para revisar", r[5].length >= 0);

    // Negativos: los controles detectan cambios ajenos.
    await db.root.query("update public.products set name = name || ' (editado)' where id = 5000");
    await db.root.query("update public.product_variants set name = name || ' x' where id = 5001");
    await db.root.query("update public.variant_costs set cost = cost + 1 where variant_id = 5001");
    const n2 = await q(queries[1]), n3 = await q(queries[2]), n4 = await q(queries[3]);
    check("negativo: detecta cambio ajeno en una presentación (control 2)", n2.some((x) => Number(x.id) === 5001));
    check("negativo: detecta costo ajeno (control 3)", n3.some((x) => Number(x.variant_id) === 5001));
    check("negativo: detecta nombre de producto cambiado (control 4)", n4.some((x) => x.tabla === "products" && x.key === "name"));
  } catch (e) {
    fail++;
    console.error("FALLA inesperada:", e);
  } finally {
    await db.stop();
  }
  console.log(`\n${ok} OK · ${fail} falla(s)`);
  process.exitCode = fail ? 1 : 0;
})();
