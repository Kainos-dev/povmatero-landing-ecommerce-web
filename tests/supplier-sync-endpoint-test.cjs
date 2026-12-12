// /api/sync-mayorista sin red: Supabase y el mayorista simulados.
//   node tests/supplier-sync-endpoint-test.cjs
"use strict";
const H = require("./supplier-sync-helpers.cjs");
const handler = require("../api/sync-mayorista.js");

let ok = 0, fail = 0;
const check = (n, c, d = "") => { c ? ok++ : fail++; console.log(`${c ? "OK   " : "FALLA"} ${n}${!c && d !== "" ? "  → " + JSON.stringify(d) : ""}`); };
const fx = H.supplierPages();
const SYNC_KEY = "k".repeat(64);
const ENV = { CRON_SECRET: "s".repeat(32), SUPABASE_SECRET_KEY: "sb_secret_test", SUPPLIER_SYNC_KEY: SYNC_KEY };
const ADMIN_TOKEN = "eyJ" + "a".repeat(60);

function fakeRes() {
  return { statusCode: 200, headers: {}, body: "", setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { this.body = b ?? ""; this.done = true; } };
}
// Supabase simulado: registra las RPC y responde según «script».
function fakeSupabase(script = {}) {
  const calls = [];
  const fn = async (url, init) => {
    const u = new URL(url);
    if (u.hostname !== "local.test") throw new Error("Supabase real: " + url);
    const name = u.pathname.split("/").pop();
    const body = JSON.parse(init.body);
    calls.push({ name, body, auth: init.headers.Authorization, apikey: init.headers.apikey, key: init.headers["x-povmatero-sync-key"] });
    const r = script[name] ? await script[name](body, init) : { status: 200, json: null };
    return new Response(r.json === undefined ? "" : JSON.stringify(r.json), { status: r.status ?? 200 });
  };
  return { fn, calls };
}
async function call({ method = "GET", auth, sb, supplier, env = ENV, body }) {
  const res = fakeRes();
  const log = [];
  await handler({ method, headers: auth ? { authorization: auth } : {}, body }, res, {
    env, fetchImpl: sb.fn, supabaseUrl: "https://local.test", publishableKey: "sb_publishable_test",
    supplierFetch: supplier ?? H.supplierFetch({ pages: fx.pages, robots: fx.robots, log }), sleep: async () => {},
  });
  return { res, json: res.body ? JSON.parse(res.body) : null, log };
}
const okScript = {
  supplier_sync_begin: () => ({ json: { run_id: 7 } }),
  supplier_sync_finish: (b) => ({ json: { status: "ok", stats: { pendientes: 3, n: b.p_result.products.length } } }),
  supplier_sync_fail: () => ({ json: null }),
};

(async () => {
  // Autenticación
  let sb = fakeSupabase(okScript);
  let r = await call({ sb });
  check("GET sin secreto → 401 y no consulta nada", r.res.statusCode === 401 && sb.calls.length === 0 && r.log.length === 0);
  r = await call({ sb, auth: "Bearer " + "x".repeat(32) });
  check("GET con secreto incorrecto → 401", r.res.statusCode === 401 && sb.calls.length === 0);
  r = await call({ sb, auth: "Bearer " + ENV.CRON_SECRET, env: {} });
  check("sin variables en Vercel → 503", r.res.statusCode === 503 && sb.calls.length === 0);
  for (const [label, env] of [["sin SUPPLIER_SYNC_KEY", { ...ENV, SUPPLIER_SYNC_KEY: undefined }], ["SUPPLIER_SYNC_KEY corta", { ...ENV, SUPPLIER_SYNC_KEY: "corta" }], ["sin SUPABASE_SECRET_KEY", { ...ENV, SUPABASE_SECRET_KEY: undefined }]]) {
    r = await call({ sb, auth: "Bearer " + ENV.CRON_SECRET, env });
    const r2 = await call({ sb, method: "POST", auth: "Bearer " + ADMIN_TOKEN, env, body: { action: "configurar", auto_apply: true } });
    check(`${label} → 503 (tarea diaria y panel) sin tocar nada`, r.res.statusCode === 503 && r2.res.statusCode === 503 && sb.calls.length === 0 && r.log.length === 0);
  }
  r = await call({ sb, method: "POST" });
  check("POST sin sesión → 401", r.res.statusCode === 401 && sb.calls.length === 0);
  r = await call({ sb, method: "PUT", auth: "Bearer " + ENV.CRON_SECRET });
  check("otro método → 405", r.res.statusCode === 405);
  r = await call({ sb, method: "POST", auth: "Bearer " + ENV.CRON_SECRET + "; drop" });
  check("token con caracteres raros → 401", r.res.statusCode === 401);

  // Preview / development: nunca consulta ni registra (comparten base con producción)
  for (const vercelEnv of ["preview", "development"]) {
    sb = fakeSupabase(okScript);
    r = await call({ sb, auth: "Bearer " + ENV.CRON_SECRET, env: { ...ENV, VERCEL_ENV: vercelEnv } });
    check(`VERCEL_ENV=${vercelEnv}: tarea diaria → 403 sin tocar base ni mayorista`, r.res.statusCode === 403 && sb.calls.length === 0 && r.log.length === 0);
    r = await call({ sb, method: "POST", auth: "Bearer " + ADMIN_TOKEN, env: { ...ENV, VERCEL_ENV: vercelEnv } });
    check(`VERCEL_ENV=${vercelEnv}: «Consultar ahora» de un admin → 403 sin tocar nada`, r.res.statusCode === 403 && sb.calls.length === 0 && r.log.length === 0);
  }
  sb = fakeSupabase(okScript);
  r = await call({ sb, auth: "Bearer " + ENV.CRON_SECRET, env: { ...ENV, VERCEL_ENV: "production" } });
  check("VERCEL_ENV=production: la tarea diaria corre", r.res.statusCode === 200 && sb.calls.some((c) => c.name === "supplier_sync_finish"));

  // No admin: la base rechaza ANTES de pedir nada al mayorista.
  sb = fakeSupabase({ supplier_sync_begin: () => ({ status: 403, json: { code: "42501", message: "Solo administradores." } }) });
  r = await call({ sb, method: "POST", auth: "Bearer " + ADMIN_TOKEN });
  check("un cliente (no admin) → 403 sin ningún pedido al mayorista", r.res.statusCode === 403 && r.log.length === 0 && sb.calls.length === 1);

  // Manual con sesión: usa la clave publicable + el token del admin (nunca la secreta).
  sb = fakeSupabase(okScript);
  r = await call({ sb, method: "POST", auth: "Bearer " + ADMIN_TOKEN });
  const fin = sb.calls.find((c) => c.name === "supplier_sync_finish");
  check("manual: 200 con el resultado", r.res.statusCode === 200 && r.json.status === "ok" && r.json.run_id === 7, r.json);
  check("manual: entrega a la base los 108 productos", fin && fin.body.p_result.products.length === 108 && fin.body.p_result.declared === 108);
  check("manual: la consulta la inicia la sesión del admin (la base verifica que sea admin)", sb.calls[0].auth === "Bearer " + ADMIN_TOKEN && sb.calls[0].apikey === "sb_publishable_test");
  check("manual: el catálogo lo entrega SIEMPRE el servidor (clave secreta), nunca la sesión del admin", fin.auth === "Bearer sb_secret_test" && fin.apikey === "sb_secret_test");
  check("manual: todas las llamadas llevan la clave del servidor", sb.calls.every((c) => c.key === SYNC_KEY));
  sb = fakeSupabase(okScript);
  r = await call({ sb, method: "POST", auth: "Bearer " + ADMIN_TOKEN, body: { action: "consultar", products: [{ id: 1, unit_price: 1 }], p_result: { products: [] } } });
  const fin2 = sb.calls.find((c) => c.name === "supplier_sync_finish");
  check("manual: lo que mande el navegador no llega como catálogo (se lee siempre del mayorista)", r.res.statusCode === 200 && fin2.body.p_result.products.length === 108 && !fin2.body.p_result.products.some((p) => p.id === 1));
  sb = fakeSupabase({ ...okScript, supplier_sync_finish: () => ({ status: 500, json: { message: "boom" } }) });
  r = await call({ sb, method: "POST", auth: "Bearer " + ADMIN_TOKEN });
  check("manual: si falla el registro, también cierra con la clave secreta", sb.calls.filter((c) => c.name === "supplier_sync_fail").every((c) => c.auth === "Bearer sb_secret_test" && c.key === SYNC_KEY) && sb.calls.some((c) => c.name === "supplier_sync_fail"));
  check("manual: begin con trigger «manual»", sb.calls[0].name === "supplier_sync_begin" && sb.calls[0].body.p_trigger === "manual");
  check("Cache-Control: no-store", r.res.headers["cache-control"] === "no-store");

  // Cron
  sb = fakeSupabase(okScript);
  r = await call({ sb, auth: "Bearer " + ENV.CRON_SECRET });
  check("cron: usa la clave secreta + la clave del servidor y trigger «cron»", r.res.statusCode === 200 && sb.calls.every((c) => c.auth === "Bearer sb_secret_test" && c.key === SYNC_KEY) && sb.calls[0].body.p_trigger === "cron");
  check("cron: 10 pedidos al mayorista (robots + 9 páginas)", r.log.length === 10, r.log.length);

  // Saltos
  for (const skip of ["en_curso", "muy_seguido", "desactivada", "ya_corrio_hoy"]) {
    sb = fakeSupabase({ supplier_sync_begin: () => ({ json: { skip } }) });
    r = await call({ sb, auth: "Bearer " + ENV.CRON_SECRET });
    check(`begin «${skip}» → no se consulta al mayorista`, r.res.statusCode === 200 && r.json.skip === skip && r.log.length === 0 && sb.calls.length === 1);
  }

  // Catálogo incompleto → fail (incompleto), nunca finish
  sb = fakeSupabase(okScript);
  const short = fx.pages.map((h) => H.removeProduct(h, 350694135));
  r = await call({ sb, auth: "Bearer " + ENV.CRON_SECRET, supplier: H.supplierFetch({ pages: short, robots: fx.robots }) });
  const failCall = sb.calls.find((c) => c.name === "supplier_sync_fail");
  check("catálogo incompleto → se registra como incompleto y no se entrega", r.json.status === "incompleto" && failCall?.body.p_stats.incompleto === true && !sb.calls.some((c) => c.name === "supplier_sync_finish"), r.json);

  // Mayorista caído
  sb = fakeSupabase(okScript);
  r = await call({ sb, auth: "Bearer " + ENV.CRON_SECRET, supplier: async () => { throw new TypeError("fetch failed"); } });
  check("mayorista sin conexión → incompleto, sin entregar nada", r.json.status === "incompleto" && /conexión/.test(r.json.message) && !sb.calls.some((c) => c.name === "supplier_sync_finish"), r.json);

  // La base falla al registrar → 502 y se intenta cerrar la ejecución
  sb = fakeSupabase({ ...okScript, supplier_sync_finish: () => ({ status: 500, json: { message: "boom" } }) });
  r = await call({ sb, auth: "Bearer " + ENV.CRON_SECRET });
  check("si la base falla al registrar → 502 y se cierra la ejecución como error", r.res.statusCode === 502 && sb.calls.some((c) => c.name === "supplier_sync_fail"));

  // Base caída al empezar
  sb = fakeSupabase({ supplier_sync_begin: () => ({ status: 503, json: { message: "down" } }) });
  r = await call({ sb, auth: "Bearer " + ENV.CRON_SECRET });
  check("base caída al empezar → 502 sin consultar al mayorista", r.res.statusCode === 502 && r.log.length === 0);

  // Operaciones del panel: siempre por acá, con la sesión del admin + la clave del servidor.
  const ACTIONS = [
    ["aplicar", { ids: [1, 2], formula_ids: [2] }, "supplier_apply_changes", { p_ids: [1, 2], p_formula_ids: [2] }],
    ["aplicar", { ids: ["3"] }, "supplier_apply_changes", { p_ids: [3], p_formula_ids: [] }],
    ["descartar", { ids: [4] }, "supplier_reject_changes", { p_ids: [4] }],
    ["revertir", { id: 5 }, "supplier_revert_change", { p_id: 5 }],
    ["vincular", { variant_id: 6, supplier_product_id: 350694135 }, "supplier_link_variant", { p_variant_id: 6, p_supplier_product_id: 350694135 }],
    ["excluir", { variant_id: 7, note: "propio" }, "supplier_exclude_variant", { p_variant_id: 7, p_note: "propio" }],
    ["excluir", { variant_id: 7 }, "supplier_exclude_variant", { p_variant_id: 7, p_note: null }],
    ["desvincular", { variant_id: 8 }, "supplier_unlink_variant", { p_variant_id: 8 }],
    ["ignorar", { id: 9, ignored: true }, "supplier_set_product_ignored", { p_id: 9, p_ignored: true }],
    ["configurar", { auto_fetch: true }, "supplier_update_settings", { p_auto_fetch: true, p_auto_apply: null }],
    ["configurar", { auto_apply: false }, "supplier_update_settings", { p_auto_fetch: null, p_auto_apply: false }],
  ];
  for (const [action, args, rpc, expected] of ACTIONS) {
    sb = fakeSupabase({ [rpc]: () => ({ json: { result: "ok" } }) });
    r = await call({ sb, method: "POST", auth: "Bearer " + ADMIN_TOKEN, body: JSON.stringify({ action, ...args }) });
    const c = sb.calls[0];
    check(`«${action}» ${JSON.stringify(args)} → ${rpc} con la sesión del admin y la clave`,
      r.res.statusCode === 200 && r.json.data?.result === "ok" && sb.calls.length === 1 && c.name === rpc && JSON.stringify(c.body) === JSON.stringify(expected)
        && c.auth === "Bearer " + ADMIN_TOKEN && c.apikey === "sb_publishable_test" && c.key === SYNC_KEY && r.log.length === 0, { status: r.res.statusCode, c, json: r.json });
  }
  const BAD = [
    [{ action: "borrar_todo" }, "operación desconocida"], [{ action: "__proto__" }, "__proto__"], [{ action: "constructor" }, "constructor"],
    [{ action: "aplicar", ids: [] }, "lista vacía"], [{ action: "aplicar", ids: [1.5] }, "id decimal"], [{ action: "aplicar", ids: [-1] }, "id negativo"],
    [{ action: "aplicar", ids: Array.from({ length: 501 }, (_, i) => i + 1) }, "más de 500"], [{ action: "aplicar", ids: "1" }, "no es lista"],
    [{ action: "revertir", id: "1; drop" }, "id con texto"], [{ action: "ignorar", id: 1, ignored: "si" }, "booleano inválido"],
    [{ action: "configurar", auto_apply: "true" }, "booleano en texto"],
  ];
  for (const [body, label] of BAD) {
    sb = fakeSupabase({});
    r = await call({ sb, method: "POST", auth: "Bearer " + ADMIN_TOKEN, body });
    check(`pedido inválido (${label}) → 400 sin tocar la base`, r.res.statusCode === 400 && sb.calls.length === 0, r.res.statusCode);
  }
  sb = fakeSupabase({});
  r = await call({ sb, method: "POST", auth: "Bearer " + ADMIN_TOKEN, body: "{no es json" });
  check("JSON inválido → 400 sin tocar la base", r.res.statusCode === 400 && sb.calls.length === 0);
  sb = fakeSupabase({ supplier_update_settings: () => ({ status: 403, json: { code: "42501", message: "Solo administradores." } }) });
  r = await call({ sb, method: "POST", auth: "Bearer " + ADMIN_TOKEN, body: { action: "configurar", auto_apply: true } });
  check("operación de un no admin → 403 con el mensaje de la base", r.res.statusCode === 403 && r.json.error === "Solo administradores.");
  sb = fakeSupabase({ supplier_link_variant: () => ({ status: 400, json: { code: "22023", message: "Ese producto del mayorista no es una yerba." } }) });
  r = await call({ sb, method: "POST", auth: "Bearer " + ADMIN_TOKEN, body: { action: "vincular", variant_id: 1, supplier_product_id: 2 } });
  check("error de validación de la base → 400 con su mensaje", r.res.statusCode === 400 && /no es una yerba/.test(r.json.error));
  for (const vercelEnv of ["preview", "development"]) {
    sb = fakeSupabase({});
    r = await call({ sb, method: "POST", auth: "Bearer " + ADMIN_TOKEN, env: { ...ENV, VERCEL_ENV: vercelEnv }, body: { action: "aplicar", ids: [1] } });
    check(`VERCEL_ENV=${vercelEnv}: aprobar → 403 sin tocar la base`, r.res.statusCode === 403 && sb.calls.length === 0);
  }
  sb = fakeSupabase({});
  r = await call({ sb, method: "POST", body: { action: "aplicar", ids: [1] } });
  check("operación sin sesión → 401", r.res.statusCode === 401 && sb.calls.length === 0);

  // User-Agent configurable
  sb = fakeSupabase(okScript);
  const seen = [];
  await call({ sb, auth: "Bearer " + ENV.CRON_SECRET, env: { ...ENV, SUPPLIER_SYNC_UA: "MiTienda/1.0" },
    supplier: async (u, init) => { seen.push(init.headers["User-Agent"]); return H.supplierFetch({ pages: fx.pages, robots: fx.robots })(u); } });
  check("User-Agent configurable con SUPPLIER_SYNC_UA", seen.length > 0 && seen.every((x) => x === "MiTienda/1.0"));

  // Los secretos nunca salen: ni en los registros, ni en la respuesta, ni en la base
  const SECRETS = [SYNC_KEY, ENV.SUPABASE_SECRET_KEY, ENV.CRON_SECRET, ADMIN_TOKEN];
  async function captured(fn) {
    const real = { log: console.log, error: console.error, warn: console.warn }, out = [];
    for (const k of Object.keys(real)) console[k] = (...x) => out.push(x.map(String).join(" "));
    try { await fn(); } finally { Object.assign(console, real); }
    return out.join("\n");
  }
  const badKey = "m".repeat(40) + "\n" + "n".repeat(40);
  for (const [label, env] of [["SUPPLIER_SYNC_KEY", { ...ENV, SUPPLIER_SYNC_KEY: badKey }], ["SUPABASE_SECRET_KEY", { ...ENV, SUPABASE_SECRET_KEY: badKey }]]) {
    sb = fakeSupabase(okScript);
    const logged = await captured(async () => { r = await call({ sb, auth: "Bearer " + ENV.CRON_SECRET, env }); });
    check(`${label} con un salto de línea en el medio → 503, sin usarla ni mostrarla`, r.res.statusCode === 503 && sb.calls.length === 0 && logged && !/m{10}|n{10}/.test(logged + r.res.body), logged);
  }
  sb = fakeSupabase(okScript);
  r = await call({ sb, auth: "Bearer " + ENV.CRON_SECRET, env: { ...ENV, SUPPLIER_SYNC_KEY: SYNC_KEY + "\n" } });
  check("un salto de línea al final de la clave se ignora", r.res.statusCode === 200 && sb.calls.every((c) => c.key === SYNC_KEY));
  // Un error que repite los encabezados (como hace Node) en cada paso.
  const leak = (b, init) => { throw new Error("falló con " + JSON.stringify(init.headers)); };
  const leakHeader = (b, init) => { throw new Error(init.headers["x-povmatero-sync-key"] + " " + init.headers.apikey); };
  for (const [label, script, opts] of [
    ["al iniciar", { supplier_sync_begin: leakHeader }, { auth: "Bearer " + ENV.CRON_SECRET }],
    ["al registrar", { ...okScript, supplier_sync_finish: leakHeader }, { auth: "Bearer " + ENV.CRON_SECRET }],
    ["en una operación del panel", { supplier_update_settings: leak }, { method: "POST", auth: "Bearer " + ADMIN_TOKEN, body: { action: "configurar", auto_apply: false } }],
  ]) {
    sb = fakeSupabase(script);
    const logged = await captured(async () => { r = await call({ sb, ...opts }); });
    const all = logged + r.res.body + JSON.stringify(sb.calls.map((c) => c.body));
    check(`error ${label} que repite los encabezados: secretos tapados en registros, respuesta y base`,
      r.res.statusCode === 502 && /\[oculto\]/.test(logged) && !SECRETS.some((x) => all.includes(x)), logged);
  }

  console.log(`\n${ok} OK · ${fail} falla(s)`);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
