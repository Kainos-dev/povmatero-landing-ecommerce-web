// Servidor local para revisar «Sincronización mayorista» con una base AISLADA.
//
//   PW=<carpeta con node_modules> node tests/supplier-sync-local.cjs [--port 5180] [--offline] [--reset] [--demo]
//
//   * Postgres embebido con TODAS las migraciones del repo + catálogo de prueba
//     (las 32 yerbas con sus precios públicos del 2026-12-09, costos coherentes
//     con la fórmula, un mate) + las 46 vinculaciones confirmadas.
//   * El panel (/admin/) usa esta base en lugar de Supabase: nunca toca producción.
//   * «Consultar precios ahora» llama a /api/sync-mayorista (el mismo código que
//     correría en Vercel). Por defecto lee el sitio REAL del mayorista (10 pedidos,
//     2 s entre cada uno). Con --offline usa las páginas guardadas el 2026-12-09.
//   * /__local/cron simula la tarea diaria de Vercel (GET con CRON_SECRET).
//   * --demo: base nueva en cada arranque, con dos consultas ya hechas y todos los
//     casos de «Pedidos a proveedor» (tests/replenishment-demo.cjs). Sin red.
//   * La base se guarda en tests/pgdata-local-review/ (fuera de git); --reset la borra.
"use strict";
const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto");
const H = require("./supplier-sync-helpers.cjs");
const { createLocalSupabase } = require("./local-sb.cjs");
const { seedDemo } = require("./replenishment-demo.cjs");
const syncHandler = require("../api/sync-mayorista.js");
const accountsHandler = require("../api/cuentas-corrientes.js");

// Token ficticio y fijo para conectar un Patrimonik local (PATRIMONIK_POVMATERO_TOKEN).
const LOCAL_API_TOKEN = "povmatero-local-token-de-prueba-no-es-un-secreto-0001";

const ROOT = H.ROOT;
const PASSWORD = "povmatero-local";

// Candado: desde este proceso solo se puede llegar a localhost y al sitio
// público del mayorista. Cualquier otro destino (Supabase real incluido) falla.
const ALLOWED_HOSTS = new Set(["localhost", "127.0.0.1", "yerbasdelabuenamayorista.com.ar"]);
function installNetworkGuard() {
  if (globalThis.fetch.__povmateroGuard) return;
  const realFetch = globalThis.fetch;
  const guarded = (input, init) => {
    const host = new URL(typeof input === "string" || input instanceof URL ? input : input.url).hostname;
    if (!ALLOWED_HOSTS.has(host)) return Promise.reject(new Error("servidor local: destino bloqueado " + host));
    return realFetch(input, init);
  };
  guarded.__povmateroGuard = true;
  globalThis.fetch = guarded;
}
// El navegador solo puede hacer fetch/XHR a este mismo servidor (nunca a Supabase).
const CSP = "connect-src 'self'";

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".webp": "image/webp", ".jpeg": "image/jpeg", ".jpg": "image/jpeg", ".png": "image/png", ".svg": "image/svg+xml", ".json": "application/json", ".webmanifest": "application/manifest+json", ".woff2": "font/woff2", ".ico": "image/x-icon" };

async function start({ port = 5180, offline = false, reset = false, dir = path.join(__dirname, "pgdata-local-review"), pgPort = 54350, supplierFetchOverride = null, quiet = false, demo = false } = {}) {
  if (demo) { reset = true; offline = true; }
  const PORT = port, OFFLINE = offline, DIR = dir;
  const ORIGIN = `http://localhost:${PORT}`;
  const SB_URL = `${ORIGIN}/sb`;
  const KEYS = { anon: "sb_publishable_local_only", service: "sb_secret_local_only", jwt: crypto.randomBytes(32).toString("hex"), cron: "cron_local_only_" + "x".repeat(16) };
  const log = quiet ? () => {} : console.log;
  installNetworkGuard();
  if (reset) fs.rmSync(DIR, { recursive: true, force: true });
  const db = await H.startDb({ port: pgPort, dir: DIR, persistent: true });
  if (db.fresh) {
    await H.seedCatalog(db.root);
    log("Base nueva: migraciones aplicadas, 32 yerbas + 1 mate, 46 vinculaciones + Sara Compuesta 500 g excluida.");
  } else {
    log("Base existente (tests/pgdata-local-review). Usá --reset para empezar de cero.");
  }
  await db.root.query("insert into public.admin_users (user_id, role) values ($1, 'owner') on conflict do nothing", [H.USERS.admin.id]);
  await H.setSyncKey(db.root);

  const demoData = demo ? await seedDemo(db) : null;

  const sb = createLocalSupabase({
    conn: db.conn, jwtSecret: KEYS.jwt, anonKey: KEYS.anon, serviceKey: KEYS.service,
    users: H.USERS, passwords: { [H.USERS.admin.email]: PASSWORD, [H.USERS.cliente.email]: PASSWORD },
  });
  const fx = OFFLINE ? H.supplierPages() : null;
  const supplierFetch = supplierFetchOverride ?? (OFFLINE ? H.supplierFetch({ pages: demoData?.pages ?? fx.pages, robots: fx.robots }) : fetch);
  const vercel = JSON.parse(fs.readFileSync(path.join(ROOT, "vercel.json"), "utf8"));

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, ORIGIN);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    try {
      // Supabase local
      if (url.pathname.startsWith("/sb/")) {
        res.setHeader("access-control-allow-origin", ORIGIN);
        const inner = new URL(url.pathname.slice(3) + url.search, ORIGIN);
        return await sb(req, res, inner, raw);
      }
      // Funciones (mismo código que en Vercel)
      if (url.pathname === "/api/sync-mayorista") {
        req.body = raw;   // el cuerpo ya se leyó arriba
        return await syncHandler(req, res, {
          env: { CRON_SECRET: KEYS.cron, SUPABASE_SECRET_KEY: KEYS.service, SUPPLIER_SYNC_KEY: H.SYNC_KEY },
          supabaseUrl: SB_URL, publishableKey: KEYS.anon, supplierFetch,
        });
      }
      if (url.pathname === "/api/cuentas-corrientes") {
        req.body = raw;
        return await accountsHandler(req, res, { env: { PATRIMONIK_API_TOKEN: LOCAL_API_TOKEN, SUPABASE_SECRET_KEY: KEYS.service }, supabaseUrl: SB_URL });
      }
      if (url.pathname === "/__local/cron") {
        const r = await fetch(`${ORIGIN}/api/sync-mayorista`, { headers: { Authorization: `Bearer ${KEYS.cron}` } });
        res.writeHead(r.status, { "content-type": "application/json" });
        return res.end(await r.text());
      }
      if (url.pathname === "/api/track") { res.writeHead(204); return res.end(); }
      if (url.pathname.startsWith("/api/")) { res.writeHead(503, { "content-type": "application/json" }); return res.end('{"error":"no disponible en local"}'); }

      // Configuración pública de Supabase → base local
      if (url.pathname === "/js/lib/supabaseConfig.js") {
        res.writeHead(200, { "content-type": TYPES[".js"], "cache-control": "no-store" });
        return res.end(`// LOCAL: base aislada de prueba (tests/supplier-sync-local.cjs)\nexport const SUPABASE_URL = ${JSON.stringify(SB_URL)};\nexport const SUPABASE_PUBLISHABLE_KEY = ${JSON.stringify(KEYS.anon)};\n`);
      }
      // Archivos estáticos con las reescrituras de vercel.json
      let p = decodeURIComponent(url.pathname);
      for (const r of vercel.rewrites ?? []) {
        if (r.has) continue;
        const re = new RegExp("^" + r.source.replace(/:[a-z]+/g, "[^/]+") + "/?$");
        if (re.test(p)) { p = r.destination; break; }
      }
      if (p === "/") p = "/index.html";
      if (p.endsWith("/")) p += "index.html";
      const file = path.normalize(path.join(ROOT, p));
      if (!file.startsWith(ROOT) || /[\\/](tests|supabase|research|\.git)[\\/]/.test(file.slice(ROOT.length))) { res.writeHead(404); return res.end("404"); }
      fs.readFile(file, (e, d) => {
        if (e) { res.writeHead(404); return res.end("404"); }
        res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream", "cache-control": "no-store", "content-security-policy": CSP });
        res.end(d);
      });
    } catch (e) {
      console.error(e);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(PORT, "127.0.0.1", resolve));
  {
    log(`\nPanel local: ${ORIGIN}/admin/#/${demo ? "stock-rapido?tab=proveedor" : "sincronizacion-mayorista"}`);
    log(`  Admin:   ${H.USERS.admin.email} / ${PASSWORD}`);
    log(`  Cliente: ${H.USERS.cliente.email} / ${PASSWORD} (sin permisos de admin)`);
    log(`  Mayorista: ${OFFLINE ? "páginas guardadas el 2026-12-09 (--offline)" : "sitio REAL (solo lectura, 10 pedidos por consulta)"}`);
    log(`  Patrimonik local: PATRIMONIK_POVMATERO_URL=${ORIGIN}/api/cuentas-corrientes PATRIMONIK_POVMATERO_TOKEN=${LOCAL_API_TOKEN}`);
    log(`  Simular la tarea diaria: ${ORIGIN}/__local/cron`);
    log(`  Base aislada en tests/${path.basename(dir)} (no es Supabase). Ctrl+C para cerrar.\n`);
  }
  const close = async () => { await new Promise((r) => server.close(r)); await db.stop().catch(() => {}); };
  return { db, close, origin: ORIGIN, keys: KEYS, demo: demoData };
}

module.exports = { start, PASSWORD };

if (require.main === module) {
  const args = process.argv.slice(2);
  start({ port: Number(args[args.indexOf("--port") + 1]) || 5180, offline: args.includes("--offline"), reset: args.includes("--reset"), demo: args.includes("--demo"),
    ...(args.includes("--demo") ? { dir: path.join(__dirname, "pgdata-local-demo"), pgPort: 54351 } : {}) })
    .then(({ close }) => {
      const stop = async () => { await close(); process.exit(0); };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    })
    .catch((e) => { console.error(e); process.exit(1); });
}
