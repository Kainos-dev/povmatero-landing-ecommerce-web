// Sincronización mayorista (migración 20261118000000).
//
// Dos cosas distintas, a propósito separadas:
//   * CONSULTAR al mayorista: /api/sync-mayorista lee sus precios publicados y
//     arma propuestas. No cambia nada en Povmatero.
//   * APLICAR en Povmatero: supplier_apply_changes cambia costo y precio de
//     venta de las propuestas que se aprueban (la base verifica conflictos).
// Las lecturas son solo para admins (RLS). Toda escritura pasa por funciones
// de la base que registran quién y cuándo.
import { supabase } from "/js/lib/supabaseClient.js";
import { listYerbas, presentationLabel } from "./yerbas.js";

// Preview de Vercel (cualquier *.vercel.app que no sea el de producción) usa
// la MISMA base que producción: ahí esta sección es solo de lectura.
const PRODUCTION_HOST = "povmatero-landing-ecommerce-web.vercel.app";
export const IS_PREVIEW = typeof location !== "undefined"
  && location.hostname.endsWith(".vercel.app") && location.hostname !== PRODUCTION_HOST;
function guardPreview() {
  if (IS_PREVIEW) throw new Error("Vista previa (Preview): la sincronización y los cambios de precios solo se hacen desde el sitio publicado.");
}

function check({ data, error }) {
  if (error) throw error;
  return data;
}
const num = (x) => (x == null ? null : Number(x));

const CHANGE_COLUMNS = "id, run_id, variant_id, supplier_product_id, old_cost, new_cost, old_price, new_price, price_mode, flags, status, detail, created_at, decided_at, decided_by, auto_applied, reverted_at, reverted_by";
const PRODUCT_COLUMNS = "id, sku, gtin, name, url, grams, unit_price, raw_price, available, quantity_promo, kind, ignored, first_seen_at, last_seen_at, missing_since";

function moneyRow(c) {
  return { ...c, old_cost: num(c.old_cost), new_cost: num(c.new_cost), old_price: num(c.old_price), new_price: num(c.new_price) };
}

// Todo lo que muestra la sección, en paralelo.
export async function loadSupplierSync() {
  const [settings, runs, products, links, open, history, applied, yerbas] = await Promise.all([
    supabase.from("supplier_sync_settings").select("auto_fetch, auto_apply, updated_at").maybeSingle().then(check),
    supabase.from("supplier_sync_runs").select("*").order("started_at", { ascending: false }).limit(30).then(check),
    supabase.from("supplier_products").select(PRODUCT_COLUMNS).order("name").then(check),
    supabase.from("supplier_links").select("variant_id, supplier_product_id, mode, note, updated_at").then(check),
    supabase.from("supplier_price_changes").select(CHANGE_COLUMNS).in("status", ["pendiente", "conflicto"]).order("id", { ascending: false }).limit(500).then(check),
    supabase.from("supplier_price_changes").select(CHANGE_COLUMNS).in("status", ["aplicado", "rechazado", "revertido"]).order("id", { ascending: false }).limit(200).then(check),
    // Última aplicación en Povmatero (un lote comparte decided_at: misma transacción).
    supabase.from("supplier_price_changes").select("decided_at, auto_applied").in("status", ["aplicado", "revertido"]).not("decided_at", "is", null).order("decided_at", { ascending: false }).limit(500).then(check),
    listYerbas(),
  ]);

  // Presentaciones de yerba con su costo actual.
  const variants = [];
  for (const p of yerbas) for (const v of p.variants) variants.push({ ...v, product: p, label: `${p.name} · ${presentationLabel(v.name)}` });
  const ids = variants.map((v) => v.id);
  const costs = ids.length ? check(await supabase.from("variant_costs").select("variant_id, cost").in("variant_id", ids)) : [];
  const costBy = new Map(costs.map((c) => [Number(c.variant_id), Number(c.cost)]));
  for (const v of variants) v.cost = costBy.has(v.id) ? costBy.get(v.id) : null;

  for (const p of products) p.unit_price = num(p.unit_price);
  return {
    settings: settings ?? { auto_fetch: true, auto_apply: false },
    lastApplied: applied.length ? {
      at: applied[0].decided_at,
      auto: !!applied[0].auto_applied,
      count: applied.filter((a) => a.decided_at === applied[0].decided_at).length,
    } : null,
    runs,
    products,
    productById: new Map(products.map((p) => [Number(p.id), p])),
    links,
    linkByVariant: new Map(links.map((l) => [Number(l.variant_id), l])),
    linkBySupplier: new Map(links.filter((l) => l.mode === "sync").map((l) => [Number(l.supplier_product_id), l])),
    open: open.map(moneyRow),
    history: history.map(moneyRow),
    variants,
    variantById: new Map(variants.map((v) => [v.id, v])),
  };
}

export async function listSupplierPriceHistory(supplierProductId) {
  return check(await supabase.from("supplier_price_history")
    .select("unit_price, available, observed_at")
    .eq("supplier_product_id", supplierProductId)
    .order("observed_at", { ascending: false })
    .limit(30)).map((r) => ({ ...r, unit_price: num(r.unit_price) }));
}

// CONSULTAR: corre la lectura del mayorista en el servidor (no cambia precios).
export async function runSupplierSync() {
  guardPreview();
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error("Tu sesión expiró. Volvé a ingresar.");
  const res = await fetch("/api/sync-mayorista", { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  let body = null;
  try { body = await res.json(); } catch { /* sin cuerpo */ }
  if (res.status === 403) throw new Error("Solo administradores.");
  if (!res.ok) throw new Error(body?.error || `El servidor respondió ${res.status}.`);
  return body;
}

// APLICAR: formulaIds = propuestas con precio manual en las que elegiste el de la fórmula.
export async function applyChanges(ids, formulaIds = []) {
  guardPreview();
  return check(await supabase.rpc("supplier_apply_changes", { p_ids: ids, p_formula_ids: formulaIds }));
}
export async function rejectChanges(ids) {
  guardPreview();
  return check(await supabase.rpc("supplier_reject_changes", { p_ids: ids }));
}
export async function revertChange(id) {
  guardPreview();
  return check(await supabase.rpc("supplier_revert_change", { p_id: id }));
}
export async function linkVariant(variantId, supplierProductId) {
  guardPreview();
  return check(await supabase.rpc("supplier_link_variant", { p_variant_id: variantId, p_supplier_product_id: supplierProductId }));
}
export async function excludeVariant(variantId, note) {
  guardPreview();
  return check(await supabase.rpc("supplier_exclude_variant", { p_variant_id: variantId, p_note: note ?? null }));
}
export async function unlinkVariant(variantId) {
  guardPreview();
  return check(await supabase.rpc("supplier_unlink_variant", { p_variant_id: variantId }));
}
export async function setProductIgnored(id, ignored) {
  guardPreview();
  return check(await supabase.rpc("supplier_set_product_ignored", { p_id: id, p_ignored: ignored }));
}
export async function updateSettings({ autoFetch = null, autoApply = null }) {
  guardPreview();
  return check(await supabase.rpc("supplier_update_settings", { p_auto_fetch: autoFetch, p_auto_apply: autoApply }));
}

// ---------- Ayudas para sugerir vinculaciones (sin vincular nada solo) ----------
const deaccent = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const STOP = new Set(["yerba", "mate", "con", "y", "de", "para", "la", "el", "paq", "paquete", "kg", "gr", "g", "grs"]);
const words = (s) => new Set(deaccent(s).replace(/\([^)]*\)/g, " ").replace(/\d+([.,]\d+)?/g, " ").split(/[^a-z0-9]+/).filter((w) => w && !STOP.has(w)));

export function gramsOfPresentation(name) {
  const t = deaccent(name).replace(",", ".");
  let m = t.match(/^(\d+(?:\.\d+)?)\s*(?:g|gr|grs|gramos)\.?$/);
  if (m) return Number(m[1]);
  m = t.match(/^(\d+(?:\.\d+)?)\s*(?:kg|kgs|kilo|kilos)\.?$/);
  return m ? Math.round(Number(m[1]) * 1000) : null;
}

// Candidatos del mayorista para una presentación: misma cantidad de gramos,
// yerbas no ignoradas y libres, ordenadas por palabras en común. Es solo una
// lista para elegir: nunca se vincula sin que el admin confirme.
export function suggestFor(variant, data) {
  const grams = gramsOfPresentation(variant.name);
  const mine = words(`${variant.product.brand ?? ""} ${variant.product.name}`);
  return data.products
    .filter((p) => p.kind === "yerba" && !p.ignored && !p.missing_since && !data.linkBySupplier.has(Number(p.id)))
    .map((p) => {
      const theirs = words(p.name);
      const common = [...mine].filter((w) => theirs.has(w)).length;
      return { p, score: common * 10 - Math.abs([...theirs].length - [...mine].length) + (p.grams === grams ? 100 : 0) };
    })
    .filter((x) => grams == null || x.p.grams === grams)
    .sort((a, b) => b.score - a.score || a.p.name.localeCompare(b.p.name, "es"))
    .map((x) => x.p);
}
