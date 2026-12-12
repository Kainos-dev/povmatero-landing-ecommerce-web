// Utilidades compartidas por las pruebas de la sincronización con el mayorista
// y el servidor local de revisión. Nunca usan Supabase real ni la red.
"use strict";
const fs = require("fs"), path = require("path"), zlib = require("zlib");

const ROOT = path.resolve(__dirname, "..");
const PW = process.env.PW;
const req = (name) => require(require.resolve(name, { paths: [PW || __dirname] }));

const USERS = {
  admin:   { id: "99999999-9999-4999-8999-999999999999", email: "admin@test.com" },
  cliente: { id: "11111111-1111-4111-8111-111111111111", email: "cliente@test.com" },
};

// ---------- Fixtures del mayorista (páginas reales del 2026-12-09) ----------
function supplierPages() {
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(__dirname, "fixtures/mayorista-paginas.json.gz"))).toString("utf8"));
}

// Modifica el HTML de una página: precio de un producto (por id), su disponibilidad,
// lo quita o cambia la cantidad declarada.
// «4780» → «$4.780,00», como lo muestra Tiendanube.
const arsText = (n) => "$" + Number(n).toLocaleString("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function editCard(html, productId, fn) {
  return html.replace(new RegExp(`(data-store="product-item-${productId}"[\\s\\S]*?)(?=data-store="product-item-\\d+"|$)`), fn);
}
// Cambia el precio en los tres lugares: data-variants, JSON-LD y el precio final del HTML.
function setPrice(html, productId, price, { shown = price } = {}) {
  const cents = Math.round(price * 100);
  return editCard(html, productId, (block) =>
    block.replace(/(&quot;price_number&quot;:)[-\d.]+/, `$1${price}`)
         .replace(/(&quot;price_number_raw&quot;:)[-\d]+/, `$1${cents}`)
         .replace(/("price": ")[^"]*(")/, `$1${price}$2`)
         .replace(/(data-component="product-list-item\.final-price"[^>]*>)[^<]*/, (_, head) => `${head} ${arsText(shown)} `));
}
// Rebaja como la publica Tiendanube: precio final = rebajado, original tachado.
function setDiscount(html, productId, { price, compareAt }) {
  const pct = Math.round((1 - price / compareAt) * 100);
  return editCard(setPrice(html, productId, price), productId, (block) =>
    block.replace(/(&quot;compare_at_price_number&quot;:)(null|[-\d.]+)/, `$1${compareAt}`)
         .replace(/(&quot;compare_at_price_number_raw&quot;:)(null|[-\d]+)/, `$1${compareAt * 100}`)
         .replace(/(&quot;has_promotional_price&quot;:)(true|false)/, "$1true")
         .replace(/(&quot;discount_percentage_number&quot;:)(null|[-\d.]+)/, `$1${pct}`)
         .replace(/(data-component="product-list-item\.compare-price"[^>]*?)\s*style="display:none;"([^>]*>)[^<]*/, (_, a, b) => `${a}${b} ${arsText(compareAt)} `));
}
// Descuento por medio de pago (p. ej. transferencia): Tiendanube lo muestra aparte.
function setPaymentDiscount(html, productId, price) {
  return editCard(html, productId, (block) =>
    block.replace(/(&quot;price_with_payment_discount_short&quot;:)(null|&quot;[^&]*&quot;)/, `$1&quot;${arsText(price)}&quot;`));
}
function setAvailable(html, productId, available) {
  return html.replace(new RegExp(`(data-store="product-item-${productId}"[\\s\\S]*?)(?=data-store="product-item-\\d+"|$)`), (block) =>
    block.replace(/(&quot;available&quot;:)(true|false)/, `$1${available}`)
         .replace(/http:\/\/schema\.org\/(InStock|OutOfStock)/, `http://schema.org/${available ? "InStock" : "OutOfStock"}`));
}
// Tramo de una tarjeta: desde su <div> hasta el final de su JSON-LD (incluido).
function cardRange(html, productId) {
  const start = html.indexOf(`data-store="product-item-${productId}"`);
  if (start < 0) return null;
  const divStart = html.lastIndexOf("<div", html.lastIndexOf("data-product-id", start));
  const ld = html.indexOf("application/ld+json", start);
  const end = html.indexOf("</script>", ld) + "</script>".length;
  return [divStart, end];
}
function removeProduct(html, productId) {
  const r = cardRange(html, productId);
  return r ? html.slice(0, r[0]) + html.slice(r[1]) : html;
}
function setDeclared(html, n) {
  return html.replace(/LS\.productsCount = \d+;/, `LS.productsCount = ${n};`);
}
// Agrega un producto nuevo copiando una tarjeta existente con otro id/sku/nombre.
function addProduct(html, fromId, { id, sku, name, price }) {
  const [from, to] = cardRange(html, fromId);
  let card = html.slice(from, to).split(String(fromId)).join(String(id));
  card = card.replace(/("sku": ")[^"]*(")/, `$1${sku}$2`).replace(/(&quot;sku&quot;:&quot;)[^&]*/, `$1${sku}`)
             .replace(/("name": ")[^"]*(")/, `$1${name}$2`)
             .replace(/("url": ")[^"]*(")/g, `$1https://yerbasdelabuenamayorista.com.ar/productos/${sku.toLowerCase()}/$2`);
  card = setPrice(card, id, price);
  return html.slice(0, to) + card + html.slice(to);
}

// fetch simulado del mayorista. «mutate(pages)» permite cambiar el catálogo.
function supplierFetch({ pages, robots, fail = null, log = [] }) {
  return async (url) => {
    log.push(url);
    if (fail && fail(url)) throw new TypeError("fetch failed");
    const u = new URL(url);
    if (u.hostname !== "yerbasdelabuenamayorista.com.ar") throw new Error("host no permitido en pruebas: " + u.hostname);
    if (u.pathname === "/robots.txt") return new Response(robots, { status: 200 });
    const m = u.pathname.match(/^\/yerba-mate\/(?:page\/(\d+)\/)?$/);
    if (!m) return new Response("404", { status: 404 });
    const n = Number(m[1] || 1);
    const html = pages[n - 1] ?? pages[pages.length - 1];   // la última guardada es una página vacía
    return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
  };
}

// ---------- yerbaPrice() del panel, tal cual está en quickEdit.js ----------
function loadPanelYerbaPrice() {
  const src = fs.readFileSync(path.join(ROOT, "admin/js/api/quickEdit.js"), "utf8");
  const pick = (re) => { const m = src.match(re); if (!m) throw new Error(`No encontré ${re} en quickEdit.js`); return m[0]; };
  return new Function([
    pick(/const YERBA_PRICE_STEP = \d+;/), pick(/const cents = .*;/), pick(/const yerbaPrice = .*;/).replace("export ", ""), "return yerbaPrice;",
  ].join("\n"))();
}

// ---------- Clave del servidor (SUPPLIER_SYNC_KEY) de prueba ----------
// En producción la genera supabase/setup/20261118_clave_servidor_sincronizacion.sql.
const SYNC_KEY = "clave-de-prueba-del-servidor-local-" + "0123456789abcdef".repeat(4);
async function setSyncKey(root, key = SYNC_KEY) {
  await root.query(`insert into private.supplier_server_key (id, key_hash) values (true, sha256(convert_to($1, 'UTF8')))
                    on conflict (id) do update set key_hash = excluded.key_hash`, [key]);
}

// ---------- Postgres embebido con todas las migraciones ----------
const STUB = fs.readFileSync(path.join(__dirname, "db-test.cjs"), "utf8").match(/const STUB = `([\s\S]*?)`;/)[1];

async function startDb({ port = 54340, dir = path.join(__dirname, `pgdata-supplier-${Date.now()}`), persistent = false } = {}) {
  const EmbeddedPostgres = req("embedded-postgres").default;
  const { Client } = req("pg");
  const pg = new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "postgres", port, persistent, initdbFlags: ["--encoding=UTF8", "--locale=C"], onLog: () => {}, onError: () => {} });
  const fresh = !fs.existsSync(path.join(dir, "PG_VERSION"));
  if (fresh) await pg.initialise();
  await pg.start();
  const conn = async () => { const c = new Client({ host: "localhost", port, user: "postgres", password: "postgres", database: "postgres" }); await c.connect(); return c; };
  const root = await conn();
  if (fresh) {
    await root.query(STUB);
    const MIG = path.join(ROOT, "supabase/migrations");
    for (const f of fs.readdirSync(MIG).filter((f) => f.endsWith(".sql")).sort()) {
      try { await root.query(fs.readFileSync(path.join(MIG, f), "utf8")); }
      catch (e) { throw new Error(`Migración ${f}: ${e.message}`); }
    }
  }
  if (fresh) await setSyncKey(root);
  // Ejecuta como postgres, service_role, admin o un cliente (RLS real).
  // Por defecto la llamada trae la clave del servidor (como /api/sync-mayorista);
  // { key: false } o { key: "otra" } simulan al navegador / Preview.
  async function as(user, sql, params, { key = SYNC_KEY, headers = {} } = {}) {
    const c = await conn();
    try {
      await c.query("begin");
      if (user === "service") {
        await c.query("set local role service_role");
        await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: "service_role" })]);
      } else if (user === "anon") {
        await c.query("set local role anon");
        await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: "anon" })]);
      } else if (user !== "postgres") {
        await c.query("set local role authenticated");
        await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: USERS[user].id, role: "authenticated" })]);
      }
      if (user !== "postgres") {
        const h = { ...headers };
        if (key) h["x-povmatero-sync-key"] = key;
        await c.query("select set_config('request.headers', $1, true)", [JSON.stringify(h)]);
      }
      const r = await c.query(sql, params);
      await c.query("commit");
      return { ok: true, rows: r.rows, val: r.rows[0] && Object.values(r.rows[0])[0] };
    } catch (e) {
      await c.query("rollback").catch(() => {});
      return { ok: false, e, code: e.code, message: e.message };
    } finally { await c.end(); }
  }
  async function stop() {
    await root.end().catch(() => {});
    await pg.stop();
    // Windows puede tardar en soltar los archivos de Postgres recién detenido.
    if (!persistent) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
  return { pg, root, conn, as, stop, fresh };
}

// Catálogo de prueba: las 32 yerbas reales (ids, nombres y precios públicos del
// 2026-12-09) con costos coherentes con la fórmula, salvo excepciones a propósito,
// más un mate (que nunca debe cambiar).
//   * Sara Espléndida 1 kg (83): precio manual (no es el de la fórmula para su costo).
//   * Verdecita 500 g (90): sin costo cargado.
const MANUAL_PRICE_VARIANT = 83, NO_COST_VARIANT = 90, MATE_VARIANT = 5001;
async function seedCatalog(root) {
  const yerbas = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/povmatero-yerbas.json"), "utf8"));
  const cat = (await root.query("select id from public.categories where slug = 'yerbas'")).rows[0].id;
  const mates = (await root.query("select id from public.categories where slug = 'mates'")).rows[0].id;
  for (const p of yerbas) {
    await root.query("insert into public.products (id, category_id, slug, name, brand, is_active) overriding system value values ($1, $2, $3, $4, $5, true)",
      [p.id, cat, p.slug, p.name, p.brand]);
    for (const [i, v] of p.product_variants.entries()) {
      await root.query("insert into public.product_variants (id, product_id, name, price, stock, sort_order) overriding system value values ($1, $2, $3, $4, 0, $5)",
        [v.id, p.id, v.name, v.price, i]);
      await root.query("insert into public.inventory_movements (variant_id, movement_type, quantity, reason) values ($1, 'entrada', 7, 'carga de prueba')", [v.id]);
      if (v.id === NO_COST_VARIANT) continue;
      // Costo coherente con el precio: el entero más alto con ceil50(costo × 1,2) = precio.
      let cost = Math.floor(v.price / 1.2);
      if (v.id === MANUAL_PRICE_VARIANT) cost = 13000;   // fórmula daría 15.600, el precio es 16.400
      await root.query("insert into public.variant_costs (variant_id, cost) values ($1, $2)", [v.id, cost]);
    }
  }
  await root.query("insert into public.products (id, category_id, slug, name, is_active) overriding system value values (5000, $1, 'mate-imperial', 'Mate Imperial', true)", [mates]);
  await root.query("insert into public.product_variants (id, product_id, name, price, stock) overriding system value values ($1, 5000, 'Único', 30000, 0)", [MATE_VARIANT]);
  await root.query("insert into public.inventory_movements (variant_id, movement_type, quantity, reason) values ($1, 'entrada', 3, 'carga de prueba')", [MATE_VARIANT]);
  await root.query("insert into public.variant_costs (variant_id, cost) values ($1, 20000)", [MATE_VARIANT]);
  for (const t of ["products", "product_variants"]) {
    await root.query(`select setval(pg_get_serial_sequence('public.${t}', 'id'), (select max(id) from public.${t}))`);
  }
  for (const u of Object.values(USERS)) await root.query("insert into auth.users (id, email) values ($1, $2) on conflict do nothing", [u.id, u.email]);
  await root.query("insert into public.admin_users (user_id, role) values ($1, 'owner') on conflict do nothing", [USERS.admin.id]);
  await root.query(fs.readFileSync(path.join(ROOT, "supabase/imports/20261118_vinculaciones_mayorista.sql"), "utf8"));
  return { yerbas };
}

module.exports = {
  ROOT, USERS, supplierPages, supplierFetch, setPrice, setDiscount, setPaymentDiscount, arsText, setAvailable, removeProduct, setDeclared, addProduct,
  loadPanelYerbaPrice, startDb, SYNC_KEY, setSyncKey, seedCatalog, MANUAL_PRICE_VARIANT, NO_COST_VARIANT, MATE_VARIANT,
};
