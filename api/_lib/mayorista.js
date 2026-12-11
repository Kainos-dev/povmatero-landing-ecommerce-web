// Lectura del catálogo público del mayorista (Yerbas de la Buena Mayorista,
// tienda Tiendanube). Solo HTTP: sin navegador ni IA.
//
//   * Respeta robots.txt (Disallow / Allow / Crawl-delay del grupo «*»).
//   * Recorre /yerba-mate/, /yerba-mate/page/2/, … hasta la primera página vacía,
//     con una pausa entre pedidos (2 s o el Crawl-delay, el mayor).
//   * Cada tarjeta trae data-variants (JSON: precio, SKU, stock) y un JSON-LD
//     Product (nombre, URL, GTIN). El id de Tiendanube (data-store="product-item-<id>")
//     es el identificador persistente.
//   * Precio = precio FINAL vigente por unidad (paquete), el que ve el comprador:
//     data-variants.price_number. Si el producto está rebajado, Tiendanube pone
//     ahí el precio rebajado y el original en compare_at_price_number (el que se
//     muestra tachado): el tachado NUNCA se usa. Tampoco se usan los descuentos
//     por medio de pago (price_with_payment_discount_*), por cantidad
//     («4% Comprando 20 o más», price_table_discount_*) ni de carrito
//     (promotion_discount_amount_*): se guardan como dato, nunca se aplican.
//   * El precio se valida tres veces: data-variants, JSON-LD (offers.price) y el
//     precio final que muestra el HTML (product-list-item.final-price). Si no
//     coinciden, queda como precio inválido y ese producto no se actualiza.
//   * El catálogo solo es «completo» si la cantidad leída coincide con la que
//     declara la tienda en esa misma lectura (LS.productsCount), todas las
//     páginas respondieron bien y no hubo tarjetas ilegibles.
"use strict";

const ORIGIN = "https://yerbasdelabuenamayorista.com.ar";
const CATEGORY_PATH = "/yerba-mate/";
const DEFAULT_UA = "Mozilla/5.0 (compatible; price-sync/1.0)";
const MIN_DELAY_MS = 2000;
const REQUEST_TIMEOUT_MS = 15000;
const MAX_PAGES = 60;

const decode = (t) => String(t)
  .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
  .replace(/&oacute;/g, "ó").replace(/&aacute;/g, "á").replace(/&eacute;/g, "é").replace(/&iacute;/g, "í")
  .replace(/&uacute;/g, "ú").replace(/&ntilde;/g, "ñ").replace(/&amp;/g, "&");
const stripTags = (t) => decode(String(t).replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const deaccent = (s) => String(s).normalize("NFD").replace(/[̀-ͯ]/g, "");
const json = (t) => { try { return JSON.parse(t); } catch { return null; } };

// Gramos según el nombre («500 gr», «1 Kg», «5KG», «500gr», «250 G»). El peso
// que carga el mayorista no es confiable (hay un «1 kg» cargado como 0,001 kg).
function gramsFromName(name) {
  const m = deaccent(name).toLowerCase().match(/(\d+(?:[.,]\d+)?)\s*(kg|kgs|kilo|kilos|g|gr|grs|gramos)\b/);
  if (!m) return null;
  const n = Number(m[1].replace(",", "."));
  return /^k/.test(m[2]) ? Math.round(n * 1000) : Math.round(n);
}

// Yerba o accesorio (latas, mates…): misma regla que usa la tienda del mayorista
// para contar kilos («yerba» al principio del nombre), más los códigos A###.
function kindOf(sku, name) {
  if (/^a\d/i.test(sku ?? "") || /\blata\b/i.test(name)) return "accesorio";
  return /^\s*yerba\b/i.test(deaccent(name)) ? "yerba" : "accesorio";
}

// ---------------------------------------------------------------------------
// robots.txt
// ---------------------------------------------------------------------------
function parseRobots(text) {
  const groups = [];
  let current = null, lastWasAgent = false;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) continue;
    const i = line.indexOf(":");
    if (i < 0) continue;
    const key = line.slice(0, i).trim().toLowerCase(), value = line.slice(i + 1).trim();
    if (key === "user-agent") {
      if (!lastWasAgent) { current = { agents: [], rules: [], crawlDelay: null }; groups.push(current); }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (key === "allow" || key === "disallow") current.rules.push({ allow: key === "allow", path: value });
    else if (key === "crawl-delay" && Number.isFinite(Number(value))) current.crawlDelay = Number(value);
  }
  return groups;
}

function ruleMatches(pattern, path) {
  if (pattern === "") return false;
  const anchored = pattern.endsWith("$");
  const body = (anchored ? pattern.slice(0, -1) : pattern).split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp("^" + body + (anchored ? "$" : "")).test(path);
}

// ¿Puede el grupo «*» (o el de nuestro agente) leer esa ruta? La regla más larga gana; empate → Allow.
function robotsAllows(groups, path, agentToken = "price-sync") {
  const own = groups.filter((g) => g.agents.some((a) => a !== "*" && agentToken.toLowerCase().includes(a)));
  const group = own[0] ?? groups.find((g) => g.agents.includes("*"));
  if (!group) return { allowed: true, crawlDelay: null };
  let best = null;
  for (const r of group.rules) {
    if (!ruleMatches(r.path, path)) continue;
    if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow)) best = r;
  }
  return { allowed: !best || best.allow, crawlDelay: group.crawlDelay };
}

// ---------------------------------------------------------------------------
// Página del listado
// ---------------------------------------------------------------------------
function declaredCount(html) {
  const m = String(html).match(/LS\.productsCount\s*=\s*(\d+)\s*;/);
  return m ? Number(m[1]) : null;
}

// Devuelve { items, unreadable } de una página.
function parsePage(html) {
  const marks = [...String(html).matchAll(/data-store="product-item-(\d+)"/g)];
  const items = [];
  let unreadable = 0;
  marks.forEach((mark, i) => {
    const block = html.slice(mark.index, marks[i + 1]?.index ?? html.length);
    const id = mark[1];
    const variants = json(decode(block.match(/data-variants="([^"]*)"/)?.[1] ?? "")) ?? null;
    const ld = json(block.match(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/)?.[1] ?? "");
    if (!Array.isArray(variants) || !variants.length || ld?.["@type"] !== "Product") { unreadable++; return; }
    const promo = block.match(/data-promotion-type="quantity-discounts"[^>]*>([\s\S]*?)<\/div>/);
    const shown = block.match(/data-component="product-list-item\.final-price"[^>]*>([^<]*)</)?.[1];
    items.push(toProduct(id, variants, ld, promo ? stripTags(promo[1]) : null, shown));
  });
  return { items, unreadable };
}

// «$4.780,00» → 4780 (formato argentino). null si no hay número.
function parseShownPrice(text) {
  const t = String(text ?? "").replace(/[^\d.,]/g, "");
  if (!/\d/.test(t)) return null;
  const n = Number(t.replace(/\./g, "").replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

function toProduct(id, variants, ld, quantityPromo, shownText = null) {
  const name = decode(String(ld.name ?? "")).trim();
  const url = String(ld.offers?.url ?? ld.mainEntityOfPage?.["@id"] ?? "");
  const sku = String(ld.sku ?? variants[0]?.sku ?? "").trim() || null;
  const v = variants[0];
  // Precio unitario: el de la única variante, en centavos exactos. Debe coincidir
  // con el del JSON-LD; si no, o si hay varias variantes, no se toma como válido.
  let unitPrice = null, rawPrice = String(v?.price_number ?? ld.offers?.price ?? "");
  const fromVariant = Number.isInteger(v?.price_number_raw) ? v.price_number_raw / 100 : Number(v?.price_number);
  const fromLd = Number(ld.offers?.price);
  const shown = parseShownPrice(shownText);   // null si el tema no muestra el precio en el listado
  const compareAt = Number(v?.compare_at_price_number);
  if (variants.length === 1 && Number.isFinite(fromVariant) && fromVariant > 0 && fromVariant < 1e7
      && (!Number.isFinite(fromLd) || Math.abs(fromLd - fromVariant) < 0.01)
      && (shown == null || Math.abs(shown - fromVariant) < 0.01)
      && !(compareAt > 0 && Math.abs(compareAt - fromVariant) < 0.01 && v?.has_promotional_price)) {
    unitPrice = Math.round(fromVariant * 100) / 100;
  } else if (variants.length !== 1) {
    rawPrice = `${variants.length} variantes`;
  } else if (shown != null && Number.isFinite(fromVariant) && Math.abs(shown - fromVariant) >= 0.01) {
    rawPrice = `${rawPrice} (la web muestra ${shown})`;
  }
  const notes = [quantityPromo];
  if (compareAt > 0) notes.push(`rebajado: precio tachado ${compareAt} (no se usa)`);
  return {
    id: Number(id),
    sku,
    gtin: ld.gtin ? String(ld.gtin) : null,
    name,
    url,
    grams: gramsFromName(name),
    unit_price: unitPrice,
    raw_price: unitPrice == null ? rawPrice : null,
    available: variants.some((x) => x.available) && !/OutOfStock/i.test(String(ld.offers?.availability ?? "")),
    quantity_promo: notes.filter(Boolean).join(" · ") || null,
    kind: kindOf(sku, name),
  };
}

// ---------------------------------------------------------------------------
// Lectura completa
// ---------------------------------------------------------------------------
async function getText(fetchImpl, url, ua) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { headers: { "User-Agent": ua, Accept: "text/html,text/plain" }, redirect: "follow", signal: controller.signal });
    return { status: res.status, text: await res.text() };
  } finally {
    clearTimeout(timer);
  }
}

// Devuelve siempre un objeto (nunca lanza):
//   { complete, declared, pages, requests, products, error }
async function fetchCatalog({ fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now,
                              ua = DEFAULT_UA, budgetMs = 100000, delayMs = MIN_DELAY_MS } = {}) {
  const started = now();
  const out = { complete: false, declared: null, pages: 0, requests: 0, products: [], error: null };
  // Ante cualquier falla no se devuelve ningún producto (nada se aplica); solo se informa cuántos se leyeron.
  const fail = (msg) => { out.error = msg; out.extracted = out.products.length; out.products = []; return out; };
  let delay = Math.max(MIN_DELAY_MS, delayMs);
  const request = async (url) => {
    out.requests++;
    let r = await getText(fetchImpl, url, ua);
    if (r.status === 429 || r.status >= 500) {   // un reintento, con más pausa
      await sleep(delay * 2);
      out.requests++;
      r = await getText(fetchImpl, url, ua);
    }
    return r;
  };

  try {
    // 1. robots.txt
    const robots = await request(`${ORIGIN}/robots.txt`);
    if (robots.status >= 500 || robots.status === 429) return fail(`robots.txt respondió ${robots.status}: no se consultó el catálogo.`);
    if (robots.status === 200) {
      const groups = parseRobots(robots.text);
      for (const p of [CATEGORY_PATH, `${CATEGORY_PATH}page/2/`]) {
        const rule = robotsAllows(groups, p);
        if (!rule.allowed) return fail(`robots.txt no permite leer ${p}: no se consultó el catálogo.`);
        if (rule.crawlDelay) delay = Math.max(delay, rule.crawlDelay * 1000);
      }
    }

    // 2. Páginas
    const byId = new Map();
    for (let page = 1; page <= MAX_PAGES; page++) {
      if (now() - started > budgetMs) return fail(`Se agotó el tiempo (${Math.round(budgetMs / 1000)} s) en la página ${page}.`);
      await sleep(delay);
      const url = page === 1 ? `${ORIGIN}${CATEGORY_PATH}` : `${ORIGIN}${CATEGORY_PATH}page/${page}/`;
      const res = await request(url);
      if (res.status !== 200) return fail(`La página ${page} respondió ${res.status}.`);
      const declared = declaredCount(res.text);
      if (declared == null) return fail(`La página ${page} no informa la cantidad de productos.`);
      if (out.declared == null) out.declared = declared;
      else if (declared !== out.declared) return fail(`El catálogo cambió durante la lectura (${out.declared} → ${declared} productos).`);
      const { items, unreadable } = parsePage(res.text);
      if (unreadable) return fail(`La página ${page} tiene ${unreadable} producto(s) ilegible(s).`);
      if (!items.length) break;
      out.pages = page;
      for (const it of items) if (!byId.has(it.id)) byId.set(it.id, it);
      if (byId.size >= out.declared && page >= 1) {
        // Ya están todos: una página más confirmaría el final; no hace falta pedirla.
        break;
      }
      if (page === MAX_PAGES) return fail(`Más de ${MAX_PAGES} páginas: se detuvo por seguridad.`);
    }

    out.products = [...byId.values()];
    if (!out.declared || out.products.length !== out.declared) {
      return fail(`Catálogo incompleto: ${out.products.length} de ${out.declared ?? "?"} productos.`);
    }
    out.complete = true;
    return out;
  } catch (err) {
    return fail(err?.name === "AbortError" ? "El mayorista no respondió a tiempo." : `Error de conexión: ${String(err?.message ?? err).slice(0, 200)}`);
  }
}

module.exports = { fetchCatalog, parsePage, parseShownPrice, parseRobots, robotsAllows, declaredCount, gramsFromName, kindOf, ORIGIN, CATEGORY_PATH };
