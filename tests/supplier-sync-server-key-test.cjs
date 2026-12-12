// Clave del servidor y recepción del catálogo (migración 20261118), en la BASE.
//
//   * Toda escritura de la sección exige la clave del servidor (encabezado
//     x-povmatero-sync-key, solo la tiene /api/sync-mayorista en producción):
//     sin ella se rechaza aunque llame un admin o la clave secreta de Supabase
//     (así se ve un navegador, Preview o cualquier otro cliente).
//   * Recibir el catálogo (supplier_sync_finish / _fail) es SOLO del servidor:
//     un admin con la clave tampoco puede mandar precios del mayorista.
//   * La clave se guarda solo como hash y no la lee nadie por la API.
//
//   PW=<carpeta con node_modules> node tests/supplier-sync-server-key-test.cjs
"use strict";
const H = require("./supplier-sync-helpers.cjs");
const { fetchCatalog } = require("../api/_lib/mayorista.js");

let ok = 0, fail = 0;
const check = (n, c, d = "") => { c ? ok++ : fail++; console.log(`${c ? "OK   " : "FALLA"} ${n}${!c && d !== "" ? "  → " + JSON.stringify(d) : ""}`); };

const PREVIEW = "https://povmatero-landing-ecommerce-web-git-dev-kainos.vercel.app";

(async () => {
  const db = await H.startDb({ port: 54357 });
  // Cada llamada se deshace: solo importa si la base la acepta.
  async function call(user, sql, params = [], { key = H.SYNC_KEY, headers = {} } = {}) {
    const c = await db.conn();
    try {
      await c.query("begin");
      if (user === "service") {
        await c.query("set local role service_role");
        await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: "service_role" })]);
      } else if (user === "anon") {
        await c.query("set local role anon");
        await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: "anon" })]);
      } else {
        await c.query("set local role authenticated");
        await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: H.USERS[user].id, role: "authenticated" })]);
      }
      const h = { ...headers };
      if (key) h["x-povmatero-sync-key"] = key;
      await c.query("select set_config('request.headers', $1, true)", [JSON.stringify(h)]);
      const r = await c.query(sql, params);
      return { ok: true, rows: r.rows, val: r.rows[0] && Object.values(r.rows[0])[0] };
    } catch (e) {
      return { ok: false, code: e.code, message: e.message };
    } finally { await c.query("rollback").catch(() => {}); await c.end(); }
  }
  const noServer = (r) => !r.ok && r.code === "42501" && /servidor del sitio publicado/.test(r.message);
  try {
    await H.seedCatalog(db.root);
    await db.root.query("update public.supplier_sync_settings set auto_fetch = true");
    // Una consulta real (como el endpoint) para tener propuestas, vínculos y catálogo.
    const fx = H.supplierPages();
    const cat = await fetchCatalog({ fetchImpl: H.supplierFetch({ pages: fx.pages, robots: fx.robots }), sleep: async () => {} });
    const payload = JSON.stringify({ declared: cat.declared, pages: cat.pages, requests: cat.requests, products: cat.products });
    const b0 = await db.as("service", "select public.supplier_sync_begin('cron') r");
    const f0 = await db.as("service", "select public.supplier_sync_finish($1, $2::jsonb) r", [b0.val.run_id, payload]);
    check("con la clave, la tarea diaria consulta y registra el catálogo", b0.ok && f0.ok && f0.val.status === "ok", [b0.message, f0.message]);
    const change = (await db.root.query("select id from public.supplier_price_changes where status = 'pendiente' and cardinality(flags) = 0 order by id limit 1")).rows[0].id;
    const linked = (await db.root.query("select variant_id, supplier_product_id from public.supplier_links where mode = 'sync' order by variant_id limit 1")).rows[0];
    const anySp = (await db.root.query("select id from public.supplier_products where kind = 'accesorio' order by id limit 1")).rows[0].id;
    await db.root.query("update public.supplier_sync_runs set started_at = started_at - interval '2 days'");

    // Operaciones del panel (con la sesión del admin) y del servidor (service_role).
    const ADMIN_OPS = [
      ["consultar ahora (supplier_sync_begin)", "select public.supplier_sync_begin('manual') r", []],
      ["aprobar (supplier_apply_changes)", "select public.supplier_apply_changes($1::bigint[], '{}') r", [[change]]],
      ["descartar (supplier_reject_changes)", "select public.supplier_reject_changes($1::bigint[]) r", [[change]]],
      ["revertir (supplier_revert_change)", "select public.supplier_revert_change($1) r", [change]],
      ["vincular (supplier_link_variant)", "select public.supplier_link_variant($1, $2) r", [linked.variant_id, linked.supplier_product_id]],
      ["excluir (supplier_exclude_variant)", "select public.supplier_exclude_variant($1, 'x') r", [linked.variant_id]],
      ["quitar vínculo (supplier_unlink_variant)", "select public.supplier_unlink_variant($1) r", [linked.variant_id]],
      ["ignorar producto (supplier_set_product_ignored)", "select public.supplier_set_product_ignored($1, true) r", [anySp]],
      ["configurar (supplier_update_settings)", "select public.supplier_update_settings(true, true) r", []],
    ];
    const SERVER_OPS = [
      ["tarea diaria (supplier_sync_begin cron)", "select public.supplier_sync_begin('cron') r", []],
      ["registrar catálogo (supplier_sync_finish)", "select public.supplier_sync_finish(999999, '{}') r", []],
      ["cerrar con error (supplier_sync_fail)", "select public.supplier_sync_fail(999999, 'x', '{}') r", []],
    ];

    // ---- 1. Sin clave / clave equivocada / desde Preview: todo rechazado ----
    for (const [label, opts] of [
      ["sin clave (navegador)", { key: null }],
      ["con clave equivocada", { key: "x".repeat(96) }],
      ["clave correcta con un carácter cambiado", { key: H.SYNC_KEY.slice(0, -1) + "0" }],
      ["clave vacía", { key: "" }],
      ["desde una página de Preview (Origin *.vercel.app) sin clave", { key: null, headers: { origin: PREVIEW } }],
    ]) {
      const res = [];
      for (const [, sql, p] of ADMIN_OPS) res.push(await call("admin", sql, p, opts));
      for (const [, sql, p] of SERVER_OPS) res.push(await call("service", sql, p, opts));
      const all = [...ADMIN_OPS, ...SERVER_OPS];
      const notBlocked = all.map(([n], i) => [n, res[i]]).filter(([, r]) => !noServer(r)).map(([n, r]) => [n, r.message ?? "aceptada"]);
      check(`${label}: las 12 operaciones rechazadas (admin y clave secreta de Supabase)`, notBlocked.length === 0, notBlocked);
    }

    // ---- 2. Con la clave correcta: el servidor y el admin (por el servidor) operan ----
    const okAdmin = [];
    for (const [n, sql, p] of ADMIN_OPS) { const r = await call("admin", sql, p); if (!r.ok) okAdmin.push([n, r.message]); }
    check("con la clave: las 9 operaciones del panel funcionan para un admin", okAdmin.length === 0, okAdmin);
    check("con la clave: la tarea diaria empieza", (await call("service", SERVER_OPS[0][1])).ok);

    // ---- 3. La clave no reemplaza al admin ----
    const cli = [];
    for (const [n, sql, p] of ADMIN_OPS) { const r = await call("cliente", sql, p); if (r.ok || r.code !== "42501") cli.push([n, r.message ?? "aceptada"]); }
    check("con la clave pero sin ser admin (cliente): todo rechazado", cli.length === 0, cli);
    const an = [];
    for (const [n, sql, p] of [...ADMIN_OPS, ...SERVER_OPS]) { const r = await call("anon", sql, p); if (r.ok || !/permission denied/.test(r.message)) an.push([n, r.message ?? "aceptada"]); }
    check("con la clave pero anónimo: ni siquiera puede llamar las funciones", an.length === 0, an);
    check("un admin no puede hacerse pasar por la tarea programada", ((r) => !r.ok && r.code === "22023")(await call("admin", SERVER_OPS[0][1])));

    // ---- 4. Recibir el catálogo: SOLO el servidor ----
    const begin = await db.as("admin", "select public.supplier_sync_begin('manual') r");
    check("consulta manual: el admin (con la clave, por el servidor) la puede iniciar", begin.ok && begin.val.run_id > 0, begin.message);
    const evil = JSON.stringify({ declared: cat.declared, products: cat.products.map((p) => ({ ...p, unit_price: p.unit_price ? 1 : p.unit_price })) });
    const fin = await call("admin", "select public.supplier_sync_finish($1, $2::jsonb) r", [begin.val.run_id, evil]);
    check("un admin CON la clave no puede entregar un catálogo (precios inventados)", !fin.ok && /permission denied/.test(fin.message), fin.message);
    const fl = await call("admin", "select public.supplier_sync_fail($1, 'x', '{}') r", [begin.val.run_id]);
    check("…ni cerrar la consulta", !fl.ok && /permission denied/.test(fl.message), fl.message);
    const privs = (await db.root.query(`select
        has_function_privilege('authenticated', 'public.supplier_sync_finish(bigint, jsonb)', 'execute') a_fin,
        has_function_privilege('authenticated', 'public.supplier_sync_fail(bigint, text, jsonb)', 'execute') a_fail,
        has_function_privilege('service_role', 'public.supplier_sync_finish(bigint, jsonb)', 'execute') s_fin,
        has_function_privilege('service_role', 'public.supplier_sync_fail(bigint, text, jsonb)', 'execute') s_fail,
        has_function_privilege('authenticated', 'public.supplier_sync_begin(text)', 'execute') a_begin`)).rows[0];
    check("permisos: finish/fail solo service_role; begin también authenticated (consulta manual)",
      !privs.a_fin && !privs.a_fail && privs.s_fin && privs.s_fail && privs.a_begin, privs);
    const finOk = await db.as("service", "select public.supplier_sync_finish($1, $2::jsonb) r", [begin.val.run_id, payload]);
    check("…y el servidor registra la consulta manual que inició el admin", finOk.ok && finOk.val.status === "ok", finOk.message);
    const tiny = (await db.root.query("select count(*)::int n from public.supplier_products where unit_price = 1")).rows[0].n;
    check("ningún precio inventado llegó a la base", tiny === 0);

    // ---- 5. La clave secreta de Supabase sola no alcanza ni escribe directo ----
    for (const [t, sql] of [["supplier_price_changes", "insert into public.supplier_price_changes (variant_id, new_cost, old_price, price_mode) values (5, 1, 1, 'formula')"],
                            ["supplier_links", "update public.supplier_links set mode = 'manual', supplier_product_id = null"],
                            ["supplier_products", "update public.supplier_products set unit_price = 1"],
                            ["supplier_sync_settings", "update public.supplier_sync_settings set auto_apply = true"]]) {
      const r = await call("service", sql);
      check(`${t}: la clave secreta de Supabase no escribe directo`, !r.ok && /permission denied/.test(r.message), r.message);
    }

    // ---- 6. La clave guardada ----
    const keyRow = (await db.root.query("select key_hash from private.supplier_server_key")).rows[0];
    check("se guarda solo el hash SHA-256 (32 bytes), no la clave", keyRow.key_hash.length === 32 && !keyRow.key_hash.toString("utf8").includes(H.SYNC_KEY.slice(0, 16)));
    for (const u of ["anon", "cliente", "admin", "service"]) {
      const r = await call(u, "select key_hash from private.supplier_server_key");
      check(`la tabla de la clave no la lee ${u}`, !r.ok && /permission denied/.test(r.message), r.message);
    }
    const fnPriv = (await db.root.query(`select count(*)::int n from pg_proc where pronamespace = 'private'::regnamespace
        and proname in ('supplier_server_ok', 'supplier_require_server', 'supplier_is_service')
        and not has_function_privilege('authenticated', oid, 'execute') and not has_function_privilege('anon', oid, 'execute')`)).rows[0].n;
    check("las funciones de la clave no se pueden llamar desde la API", fnPriv === 3);

    // ---- 7. Rotar la clave (y sin clave cargada) ----
    const NEW = "otra-clave-rotada-" + "f".repeat(40);
    await H.setSyncKey(db.root, NEW);
    check("rotar: la clave anterior deja de servir", noServer(await call("admin", ADMIN_OPS[8][1])));
    check("rotar: la nueva funciona", (await call("admin", ADMIN_OPS[8][1], [], { key: NEW })).ok);
    await db.root.query("delete from private.supplier_server_key");
    const none = [];
    for (const [n, sql, p] of ADMIN_OPS) if (!noServer(await call("admin", sql, p, { key: NEW }))) none.push(n);
    check("sin clave cargada en la base: todo bloqueado", none.length === 0, none);
    const short = "corta";
    await H.setSyncKey(db.root, short);
    check("una clave de menos de 32 caracteres nunca se acepta", noServer(await call("admin", ADMIN_OPS[8][1], [], { key: short })));
    // El SQL de instalación de la clave (el que se corre en producción).
    const setup = require("fs").readFileSync(H.ROOT + "/supabase/setup/20261118_clave_servidor_sincronizacion.sql", "utf8");
    const gen = (await db.root.query(setup)).rows[0];
    const genKey = gen.copiar_en_vercel_supplier_sync_key;
    check("el SQL de instalación genera una clave larga (96 caracteres hex)", /^[0-9a-f]{96}$/.test(genKey), genKey?.length);
    check("…que funciona", (await call("admin", ADMIN_OPS[8][1], [], { key: genKey })).ok);
    check("…y reemplaza a la anterior", noServer(await call("admin", ADMIN_OPS[8][1], [], { key: short })));
    const gen2 = (await db.root.query(setup)).rows[0].copiar_en_vercel_supplier_sync_key;
    check("correrlo otra vez rota la clave (la anterior deja de servir)", gen2 !== genKey && noServer(await call("admin", ADMIN_OPS[8][1], [], { key: genKey })) && (await call("admin", ADMIN_OPS[8][1], [], { key: gen2 })).ok);
  } catch (e) {
    fail++;
    console.error("FALLA inesperada:", e);
  } finally {
    await db.stop();
  }
  console.log(`\n${ok} OK · ${fail} falla(s)`);
  process.exitCode = fail ? 1 : 0;
})();
