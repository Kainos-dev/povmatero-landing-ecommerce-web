// /api/sync-mayorista sin red: Supabase y el mayorista simulados.
//   node tests/supplier-sync-endpoint-test.cjs
"use strict";
const H = require("./supplier-sync-helpers.cjs");
const handler = require("../api/sync-mayorista.js");

let ok = 0, fail = 0;
const check = (n, c, d = "") => { c ? ok++ : fail++; console.log(`${c ? "OK   " : "FALLA"} ${n}${!c && d !== "" ? "  → " + JSON.stringify(d) : ""}`); };
const fx = H.supplierPages();
const ENV = { CRON_SECRET: "s".repeat(32), SUPABASE_SECRET_KEY: "sb_secret_test" };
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
    calls.push({ name, body, auth: init.headers.Authorization, apikey: init.headers.apikey });
    const r = script[name] ? await script[name](body, init) : { status: 200, json: null };
    return new Response(r.json === undefined ? "" : JSON.stringify(r.json), { status: r.status ?? 200 });
  };
  return { fn, calls };
}
async function call({ method = "GET", auth, sb, supplier, env = ENV }) {
  const res = fakeRes();
  const log = [];
  await handler({ method, headers: auth ? { authorization: auth } : {} }, res, {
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
  check("manual: usa la sesión del admin, no la clave secreta", sb.calls.every((c) => c.auth === "Bearer " + ADMIN_TOKEN && c.apikey === "sb_publishable_test"));
  check("manual: begin con trigger «manual»", sb.calls[0].name === "supplier_sync_begin" && sb.calls[0].body.p_trigger === "manual");
  check("Cache-Control: no-store", r.res.headers["cache-control"] === "no-store");

  // Cron
  sb = fakeSupabase(okScript);
  r = await call({ sb, auth: "Bearer " + ENV.CRON_SECRET });
  check("cron: usa la clave secreta y trigger «cron»", r.res.statusCode === 200 && sb.calls.every((c) => c.auth === "Bearer sb_secret_test") && sb.calls[0].body.p_trigger === "cron");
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

  // User-Agent configurable
  sb = fakeSupabase(okScript);
  const seen = [];
  await call({ sb, auth: "Bearer " + ENV.CRON_SECRET, env: { ...ENV, SUPPLIER_SYNC_UA: "MiTienda/1.0" },
    supplier: async (u, init) => { seen.push(init.headers["User-Agent"]); return H.supplierFetch({ pages: fx.pages, robots: fx.robots })(u); } });
  check("User-Agent configurable con SUPPLIER_SYNC_UA", seen.length > 0 && seen.every((x) => x === "MiTienda/1.0"));

  console.log(`\n${ok} OK · ${fail} falla(s)`);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
