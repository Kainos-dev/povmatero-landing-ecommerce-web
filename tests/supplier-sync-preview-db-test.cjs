// Bloqueo de Preview DEL LADO DE LA BASE (20261118): las 11 funciones que
// escriben rechazan llamadas cuyo Origin (o Referer) es un *.vercel.app que no
// es el de producción. Se simulan los request.headers que pasa PostgREST.
//
//   PW=<carpeta con node_modules> node tests/supplier-sync-preview-db-test.cjs
"use strict";
const H = require("./supplier-sync-helpers.cjs");

let ok = 0, fail = 0;
const check = (n, c, d = "") => { c ? ok++ : fail++; console.log(`${c ? "OK   " : "FALLA"} ${n}${!c && d !== "" ? "  → " + JSON.stringify(d) : ""}`); };

const PROD = "https://povmatero-landing-ecommerce-web.vercel.app";
const PREVIEWS = [
  "https://povmatero-landing-ecommerce-web-git-dev-kainos.vercel.app",
  "https://povmatero-landing-ecommerce-web-4f9a2kq1x-kainos.vercel.app",
];

(async () => {
  const db = await H.startDb({ port: 54357 });
  // Ejecuta como admin (o service) con los encabezados HTTP dados.
  async function call(sql, params, { headers = null, user = "admin" } = {}) {
    const c = await db.conn();
    try {
      await c.query("begin");
      if (user === "service") {
        await c.query("set local role service_role");
        await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: "service_role" })]);
      } else {
        await c.query("set local role authenticated");
        await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: H.USERS[user].id, role: "authenticated" })]);
      }
      if (headers) await c.query("select set_config('request.headers', $1, true)", [JSON.stringify(headers)]);
      const r = await c.query(sql, params);
      await c.query("rollback");   // cada llamada se deshace: solo importa si la base la acepta
      return { ok: true, rows: r.rows };
    } catch (e) {
      await c.query("rollback").catch(() => {});
      return { ok: false, code: e.code, message: e.message };
    } finally { await c.end(); }
  }
  const blocked = (r) => !r.ok && r.code === "42501" && /Preview/.test(r.message);
  try {
    await H.seedCatalog(db.root);
    // Una propuesta real para poder aprobar / descartar / revertir.
    const fx = H.supplierPages();
    const { fetchCatalog } = require("../api/_lib/mayorista.js");
    const cat = await fetchCatalog({ fetchImpl: H.supplierFetch({ pages: fx.pages, robots: fx.robots }), sleep: async () => {} });
    const b = await call("select public.supplier_sync_begin('cron') r", [], { user: "service" });
    check("tarea diaria (service, sin Origin) puede empezar", b.ok, b.message);
    const realBegin = await db.as("service", "select public.supplier_sync_begin('cron') r");
    await db.as("service", "select public.supplier_sync_finish($1, $2::jsonb) r", [realBegin.val.run_id, JSON.stringify({ declared: cat.declared, products: cat.products })]);
    const change = (await db.root.query("select id, variant_id from public.supplier_price_changes where status = 'pendiente' order by id limit 1")).rows[0];
    const linked = (await db.root.query("select variant_id, supplier_product_id from public.supplier_links where mode = 'sync' order by variant_id limit 1")).rows[0];
    const anySp = (await db.root.query("select id from public.supplier_products order by id limit 1")).rows[0].id;

    const OPS = [
      ["consultar ahora (supplier_sync_begin)", "select public.supplier_sync_begin('manual') r", []],
      ["aprobar (supplier_apply_changes)", "select public.supplier_apply_changes($1::bigint[], '{}') r", [[change.id]]],
      ["descartar (supplier_reject_changes)", "select public.supplier_reject_changes($1::bigint[]) r", [[change.id]]],
      ["revertir (supplier_revert_change)", "select public.supplier_revert_change($1) r", [change.id]],
      ["vincular (supplier_link_variant)", "select public.supplier_link_variant($1, $2) r", [linked.variant_id, linked.supplier_product_id]],
      ["excluir (supplier_exclude_variant)", "select public.supplier_exclude_variant($1, 'x') r", [linked.variant_id]],
      ["quitar vínculo (supplier_unlink_variant)", "select public.supplier_unlink_variant($1) r", [linked.variant_id]],
      ["ignorar producto (supplier_set_product_ignored)", "select public.supplier_set_product_ignored($1, true) r", [anySp]],
      ["configurar (supplier_update_settings)", "select public.supplier_update_settings(true, true) r", []],
      ["cerrar con error (supplier_sync_fail)", "select public.supplier_sync_fail(999999, 'x', '{}') r", []],
      ["registrar (supplier_sync_finish)", "select public.supplier_sync_finish(999999, '{}') r", []],
    ];
    for (const origin of PREVIEWS) {
      const res = await Promise.all(OPS.map(([, sql, p]) => call(sql, p, { headers: { origin } })));
      const notBlocked = OPS.filter((_, i) => !blocked(res[i])).map(([n], i) => [n, res[i].message ?? "aceptada"]);
      check(`Origin ${origin.replace("https://", "").slice(0, 48)}…: las 11 operaciones rechazadas`, notBlocked.length === 0, notBlocked);
    }
    check("Referer de Preview (sin Origin) también se rechaza",
      blocked(await call(OPS[8][1], [], { headers: { referer: PREVIEWS[0] + "/admin/" } })));
    check("Origin con mayúsculas también se rechaza",
      blocked(await call(OPS[8][1], [], { headers: { origin: PREVIEWS[0].toUpperCase().replace("HTTPS", "https") } })));

    for (const [label, headers] of [["producción", { origin: PROD }], ["localhost", { origin: "http://localhost:5180" }], ["sin encabezados", null], ["otro dominio propio", { origin: "https://www.povmatero.com" }]]) {
      const s = await call(OPS[8][1], [], { headers });
      const a = await call(OPS[1][1], OPS[1][2], { headers });
      check(`desde ${label}: configurar y aprobar funcionan`, s.ok && a.ok, [s.message, a.message]);
    }
    check("un dominio que solo imita (…vercel.app.otro.com) no se trata como Preview",
      (await call(OPS[8][1], [], { headers: { origin: "https://x.vercel.app.otro.com" } })).ok);
    check("la tarea diaria con Origin de producción o sin Origin registra igual",
      (await call("select public.supplier_sync_begin('cron') r", [], { user: "service", headers: { origin: PROD } })).ok);
    check("un cliente sin permisos sigue recibiendo «Solo administradores» (no el aviso de Preview)",
      ((r) => !r.ok && /Solo administradores/.test(r.message))(await call(OPS[8][1], [], { user: "cliente", headers: { origin: PREVIEWS[0] } })));
    const fns = (await db.root.query("select count(*)::int n from pg_proc where proname in ('supplier_from_preview','supplier_block_preview') and not has_function_privilege('authenticated', oid, 'execute') and not has_function_privilege('anon', oid, 'execute')")).rows[0].n;
    check("las funciones del bloqueo no se pueden llamar directamente", fns === 2);
  } catch (e) {
    fail++;
    console.error("FALLA inesperada:", e);
  } finally {
    await db.stop();
  }
  console.log(`\n${ok} OK · ${fail} falla(s)`);
  process.exitCode = fail ? 1 : 0;
})();
