// Antes de aplicar una propuesta (migración 20261118), y con operaciones a la vez:
//   * la vinculación sigue vigente, apunta al MISMO producto del mayorista y la
//     presentación no está excluida; el producto sigue publicado al mismo precio.
//     Si no, la propuesta queda «reemplazada» y no se toca nada.
//   * la aplicación automática solo toma propuestas SIN ninguna alerta.
//   * consultar, aplicar, descartar, revertir, vincular, excluir, desvincular,
//     ignorar y configurar toman el mismo candado: nunca se pisan.
//
//   PW=<carpeta con node_modules> node tests/supplier-sync-integrity-test.cjs
"use strict";
const H = require("./supplier-sync-helpers.cjs");
const { fetchCatalog } = require("../api/_lib/mayorista.js");

let ok = 0, fail = 0;
const check = (n, c, d = "") => { c ? ok++ : fail++; console.log(`${c ? "OK   " : "FALLA"} ${n}${!c && d !== "" ? "  → " + JSON.stringify(d) : ""}`); };
const num = (x) => (x == null ? null : Number(x));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const db = await H.startDb({ port: 54360 });
  const { root, as } = db;
  const q = async (sql, p) => (await root.query(sql, p)).rows;
  const one = async (sql, p) => (await root.query(sql, p)).rows[0];
  try {
    await H.seedCatalog(root);
    const fx = H.supplierPages();
    let pages = fx.pages;
    async function sync() {
      await root.query("update public.supplier_sync_runs set started_at = started_at - interval '2 days'");
      const cat = await fetchCatalog({ fetchImpl: H.supplierFetch({ pages, robots: fx.robots }), sleep: async () => {} });
      const b = await as("admin", "select public.supplier_sync_begin('manual') r");
      if (!b.ok || !b.val.run_id) return { ok: false, b };
      const f = await as("service", "select public.supplier_sync_finish($1, $2::jsonb) r", [b.val.run_id, JSON.stringify({ declared: cat.declared, products: cat.products })]);
      return { ok: f.ok, f, cat };
    }
    const state = async (v) => {
      const r = await one("select v.price, v.stock, v.name, c.cost from public.product_variants v left join public.variant_costs c on c.variant_id = v.id where v.id = $1", [v]);
      return { price: num(r.price), cost: num(r.cost), stock: r.stock, name: r.name };
    };
    const states = async (ids) => { const out = []; for (const v of ids) out.push(await state(v)); return out; };
    const apply = (ids) => as("admin", "select public.supplier_apply_changes($1::bigint[], '{}') r", [ids]);
    const s0 = await sync();
    check("consulta inicial completa", s0.ok, s0.f?.message ?? s0.b);
    // Propuestas sin alertas para usar en cada caso (una distinta por caso).
    const clean = await q(`select c.id, c.variant_id, c.supplier_product_id, c.new_cost from public.supplier_price_changes c
                            where c.status = 'pendiente' and cardinality(c.flags) = 0 order by c.variant_id`);
    check("hay propuestas sin alertas para probar", clean.length >= 12, clean.length);
    const take = () => clean.shift();

    // ---------- 1. Vinculación vigente antes de aplicar ----------
    // Se rompe la vinculación POR FUERA de las funciones (como si otra operación
    // hubiera ocurrido entre la consulta y la aprobación) y se intenta aplicar.
    const freeSp = Number((await one(`select id from public.supplier_products sp where kind = 'yerba'
                                         and not exists (select 1 from public.supplier_links l where l.supplier_product_id = sp.id) order by id limit 1`)).id);
    const CASES = [
      ["se quitó la vinculación", (c) => root.query("delete from public.supplier_links where variant_id = $1", [c.variant_id]), /quitó la vinculación/],
      ["la presentación se excluyó (precio manual)", (c) => root.query("update public.supplier_links set mode = 'manual', supplier_product_id = null where variant_id = $1", [c.variant_id]), /excluyó/],
      ["se vinculó a OTRO producto del mayorista", (c) => root.query("update public.supplier_links set supplier_product_id = $2 where variant_id = $1", [c.variant_id, freeSp]), /Cambió la vinculación/],
      ["el producto del mayorista dejó de aparecer", (c) => root.query("update public.supplier_products set missing_since = now() where id = $1", [c.supplier_product_id]), /ya no aparece/],
      ["el mayorista cambió el precio después de la propuesta", (c) => root.query("update public.supplier_products set unit_price = unit_price + 100 where id = $1", [c.supplier_product_id]), /cambió después de la propuesta/],
    ];
    for (const [label, breakIt, re] of CASES) {
      const c = take();
      const before = await state(c.variant_id);
      await breakIt(c);
      const r = await apply([Number(c.id)]);
      const after = await state(c.variant_id);
      const row = await one("select status, detail from public.supplier_price_changes where id = $1", [c.id]);
      check(`${label}: no se aplica, queda «reemplazada» y no cambia nada`,
        r.ok && r.val[0].result === "reemplazado" && row.status === "reemplazado" && re.test(row.detail) && JSON.stringify(after) === JSON.stringify(before),
        { r: r.val ?? r.message, row, before, after });
    }
    // Lo mismo dentro de una tanda: las demás se aplican igual.
    const okOne = take(), badOne = take();
    await root.query("update public.supplier_links set mode = 'manual', supplier_product_id = null where variant_id = $1", [badOne.variant_id]);
    const mixed = await apply([Number(okOne.id), Number(badOne.id)]);
    check("en una tanda, la vinculación rota se saltea y las demás se aplican",
      mixed.ok && mixed.val.find((x) => x.id == okOne.id).result === "aplicado" && mixed.val.find((x) => x.id == badOne.id).result === "reemplazado", mixed.val ?? mixed.message);
    check("…la aplicada quedó con el costo del mayorista", (await state(okOne.variant_id)).cost === num(okOne.new_cost));

    // ---------- 2. Aplicación automática: solo sin alertas ----------
    const flagged = await q("select id, variant_id, flags from public.supplier_price_changes where status = 'pendiente' and cardinality(flags) > 0");
    const flaggedBefore = await states(flagged.map((f) => f.variant_id));
    const autoRes = await root.query("select private.supplier_apply_many($1::bigint[], '{}', true) r", [flagged.map((f) => Number(f.id))]);
    const autoOut = autoRes.rows[0].r;
    const flaggedAfter = await states(flagged.map((f) => f.variant_id));
    const kinds = [...new Set(flagged.flatMap((f) => f.flags))].sort();
    check(`aplicación automática forzada sobre ${flagged.length} con alertas (${kinds.join(", ")}): ninguna se aplica`,
      flagged.length > 0 && autoOut.every((x) => x.result === "omitido") && JSON.stringify(flaggedAfter) === JSON.stringify(flaggedBefore), autoOut.filter((x) => x.result !== "omitido"));
    check("…incluida la de precio manual", kinds.includes("precio_manual"));
    check("…y siguen pendientes para revisión", (await one("select count(*)::int n from public.supplier_price_changes where id = any($1::bigint[]) and status = 'pendiente'", [flagged.map((f) => Number(f.id))])).n === flagged.length);

    // ---------- 3. Todas las escrituras esperan el mismo candado ----------
    const c3 = take();
    const lk = await one("select variant_id, supplier_product_id from public.supplier_links where mode = 'sync' and variant_id <> $1 order by variant_id desc limit 1", [c3.variant_id]);
    const spAcc = Number((await one("select id from public.supplier_products where kind = 'accesorio' order by id limit 1")).id);
    const OPS = [
      ["consultar (begin)", "admin", "select public.supplier_sync_begin('manual')", []],
      ["registrar catálogo (fail)", "service", "select public.supplier_sync_fail(999999, 'x', '{}')", []],
      ["aprobar", "admin", "select public.supplier_apply_changes($1::bigint[], '{}')", [[Number(c3.id)]]],
      ["descartar", "admin", "select public.supplier_reject_changes($1::bigint[])", [[Number(c3.id)]]],
      ["revertir", "admin", "select public.supplier_revert_change($1)", [Number(okOne.id)]],
      ["vincular", "admin", "select public.supplier_link_variant($1, $2)", [lk.variant_id, lk.supplier_product_id]],
      ["excluir", "admin", "select public.supplier_exclude_variant($1, 'x')", [lk.variant_id]],
      ["desvincular", "admin", "select public.supplier_unlink_variant($1)", [lk.variant_id]],
      ["ignorar", "admin", "select public.supplier_set_product_ignored($1, true)", [spAcc]],
      ["configurar", "admin", "select public.supplier_update_settings(null, null)", []],
    ];
    const waited = [];
    for (const [label, user, sql, params] of OPS) {
      const holder = await db.conn();
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hashtext('povmatero.supplier_sync'))");
      let done = false;
      // Se deshace igual: solo se mide si espera el candado.
      const p = (async () => {
        const c = await db.conn();
        try {
          await c.query("begin");
          await c.query(user === "service" ? "set local role service_role" : "set local role authenticated");
          await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(user === "service" ? { role: "service_role" } : { sub: H.USERS.admin.id, role: "authenticated" })]);
          await c.query("select set_config('request.headers', $1, true)", [JSON.stringify({ "x-povmatero-sync-key": H.SYNC_KEY })]);
          await c.query(sql, params).catch(() => {});
        } finally { done = true; await c.query("rollback").catch(() => {}); await c.end(); }
      })();
      await sleep(400);
      const blocked = !done;
      await holder.query("commit"); await holder.end();
      await p;
      if (!blocked) waited.push(label);
    }
    check("las 10 operaciones que escriben esperan el mismo candado (nunca corren a la vez)", waited.length === 0, waited);

    // ---------- 4. Carreras reales: aplicar contra excluir / desvincular / revincular / consultar ----------
    // Invariante: si la propuesta quedó «aplicado», el costo es el nuevo y se aplicó
    // con la vinculación vigente; si no, nada cambió. Nunca una pendiente para una
    // presentación excluida o sin vincular.
    const RACES = [
      ["excluir", (c) => as("admin", "select public.supplier_exclude_variant($1, 'x')", [c.variant_id])],
      ["desvincular", (c) => as("admin", "select public.supplier_unlink_variant($1)", [c.variant_id])],
      ["revincular a otro producto", async (c) => {
        const free = await one(`select id from public.supplier_products sp where kind = 'yerba' and missing_since is null and unit_price is not null
                                  and not exists (select 1 from public.supplier_links l where l.supplier_product_id = sp.id and l.mode = 'sync') order by id limit 1`);
        return as("admin", "select public.supplier_link_variant($1, $2)", [c.variant_id, free.id]);
      }],
    ];
    for (const [label, other] of RACES) {
      const bad = [];
      for (let i = 0; i < 2 && clean.length; i++) {
        const c = take();
        const before = await state(c.variant_id);
        const [ra, rb] = await Promise.all([apply([Number(c.id)]), other(c)]);
        const row = await one("select status from public.supplier_price_changes where id = $1", [c.id]);
        const after = await state(c.variant_id);
        const okState = row.status === "aplicado" ? after.cost === num(c.new_cost) : row.status === "reemplazado" && JSON.stringify(after) === JSON.stringify(before);
        if (!ra.ok || !rb.ok || !okState || after.stock !== before.stock || after.name !== before.name) bad.push({ c: c.id, row: row.status, ra: ra.message, rb: rb.message, before, after });
      }
      check(`aprobar y ${label} a la vez: resultado coherente (aplicada antes, o reemplazada sin tocar nada)`, bad.length === 0, bad);
    }
    const orphan = await one(`select count(*)::int n from public.supplier_price_changes c
                               left join public.supplier_links l on l.variant_id = c.variant_id
                              where c.status = 'pendiente' and (l.variant_id is null or l.mode <> 'sync' or l.supplier_product_id is distinct from c.supplier_product_id)`);
    check("ninguna propuesta pendiente quedó sobre una presentación excluida, sin vincular o con otro producto", orphan.n === 0, orphan);

    // Consultar y excluir a la vez: la excluida nunca recibe una propuesta.
    const target = (await one("select variant_id from public.supplier_links where mode = 'sync' order by variant_id limit 1")).variant_id;
    pages = pages.map((h) => h);   // misma foto
    const [sres, eres] = await Promise.all([sync(), as("admin", "select public.supplier_exclude_variant($1, 'x')", [target])]);
    const pend = await one("select count(*)::int n from public.supplier_price_changes where variant_id = $1 and status = 'pendiente'", [target]);
    check("consultar y excluir a la vez: la excluida no queda con propuesta pendiente", sres.ok && eres.ok && pend.n === 0, { s: sres.f?.message, e: eres.message, pend });
    const orphan2 = await one(`select count(*)::int n from public.supplier_price_changes c
                                left join public.supplier_links l on l.variant_id = c.variant_id
                               where c.status = 'pendiente' and (l.variant_id is null or l.mode <> 'sync' or l.supplier_product_id is distinct from c.supplier_product_id)`);
    check("…y después de la consulta sigue sin haber propuestas huérfanas", orphan2.n === 0, orphan2);
  } catch (e) {
    fail++;
    console.error("FALLA inesperada:", e);
  } finally {
    await db.stop();
  }
  console.log(`\n${ok} OK · ${fail} falla(s)`);
  process.exitCode = fail ? 1 : 0;
})();
