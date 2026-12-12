// Sincronización mayorista: ÚNICA puerta de escritura de la sección.
//
//   GET  con «Authorization: Bearer <CRON_SECRET>»  → tarea diaria (Vercel Cron).
//        Usa SUPABASE_SECRET_KEY. Si la consulta automática está desactivada en
//        el panel, o ya corrió bien hoy, no consulta nada.
//   POST con «Authorization: Bearer <sesión de un admin>» y cuerpo JSON:
//        {} o {action: "consultar"} → «Consultar precios ahora». La base verifica
//          que sea admin ANTES de pedir nada al mayorista (supplier_sync_begin);
//          como mucho una cada 2 minutos.
//        {action: "aplicar" | "descartar" | "revertir" | "vincular" | "excluir" |
//          "desvincular" | "ignorar" | "configurar", ...} → operaciones del panel,
//          con la sesión del admin (la base verifica que sea admin).
//
// La base exige en TODA escritura de la sección la clave del servidor
// (SUPPLIER_SYNC_KEY, encabezado x-povmatero-sync-key), que solo existe en el
// entorno Production de Vercel. El navegador nunca la ve: por eso el panel no
// llama a la base directo para escribir, sino a este endpoint. Preview no tiene
// la clave (y además este endpoint se niega a correr fuera de producción).
// Recibir el catálogo (supplier_sync_finish/_fail) se hace SIEMPRE con la clave
// secreta de Supabase: un admin no puede mandar precios del mayorista.
//
// Esta función solo LEE al mayorista y entrega el catálogo a la base
// (supplier_sync_finish). La base decide todo lo demás: propuestas, alertas,
// variación > 25 %, precios manuales y, si está activada, la aplicación
// automática. Si el catálogo está incompleto o falla, no cambia nada.
// Nunca toca stock, nombres, imágenes ni descripciones.
//
// Variables (Vercel, Production): CRON_SECRET, SUPABASE_SECRET_KEY (ya existen) y
// SUPPLIER_SYNC_KEY (nueva: supabase/setup/20261118_clave_servidor_sincronizacion.sql).
// Opcional: SUPPLIER_SYNC_UA (User-Agent con el que se identifica la consulta).
"use strict";
const { fetchCatalog } = require("./_lib/mayorista.js");

const SUPABASE_URL = "https://gubrehbalkfvzwsndbcv.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_cMxTBYTgJm1wQ2FkJ37uZg_XNyogu7M";   // pública (RLS)
const RPC_TIMEOUT_MS = 20000;

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const SKIP_TEXT = {
  en_curso: "Ya hay una consulta en curso.",
  muy_seguido: "Hubo una consulta hace menos de 2 minutos: esperá un momento.",
  desactivada: "La consulta automática está desactivada.",
  ya_corrio_hoy: "La consulta automática de hoy ya se hizo.",
};

async function rpc(base, auth, name, args, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${base.url}/rest/v1/rpc/${name}`, {
      method: "POST",
      headers: { apikey: auth.apikey, Authorization: `Bearer ${auth.token}`, "Content-Type": "application/json", "x-povmatero-sync-key": base.syncKey },
      body: JSON.stringify(args),
      signal: controller.signal,
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) {
      const err = new Error(data?.message || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = data?.code;
      throw err;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

// Los secretos van en encabezados: con un carácter inválido (un salto de línea al
// pegarlos en Vercel), Node los repite en el mensaje de error. Se exige un formato
// seguro antes de usarlos y, además, se tapan en todo mensaje que se registre.
const SECRET_FORMAT = /^[\x21-\x7e]+$/;
function safeMessage(err, secrets) {
  let text = String(err?.message ?? err);
  for (const s of secrets) if (s) text = text.split(s).join("[oculto]");
  return text.slice(0, 200);
}

function send(res, status, body) {
  res.statusCode = status;
  if (body !== undefined) {
    res.setHeader("Content-Type", "application/json");
    return res.end(JSON.stringify(body));
  }
  return res.end();
}

// ---------- Operaciones del panel (con la sesión del admin) ----------
const MAX_IDS = 500;
function bad(msg) { const e = new Error(msg); e.bad = true; return e; }
function idOf(x) {
  const n = typeof x === "string" && /^[1-9][0-9]{0,17}$/.test(x) ? Number(x) : x;
  if (!Number.isSafeInteger(n) || n <= 0) throw bad("Identificador inválido.");
  return n;
}
function idsOf(x, { allowEmpty = false } = {}) {
  if (!Array.isArray(x) || x.length > MAX_IDS || (!allowEmpty && x.length === 0)) throw bad("Lista inválida.");
  return x.map(idOf);
}
function boolOrNull(x) {
  if (x === null || x === undefined) return null;
  if (typeof x !== "boolean") throw bad("Valor inválido.");
  return x;
}
const ACTIONS = {
  aplicar:     { rpc: "supplier_apply_changes", args: (b) => ({ p_ids: idsOf(b.ids), p_formula_ids: idsOf(b.formula_ids ?? [], { allowEmpty: true }) }) },
  descartar:   { rpc: "supplier_reject_changes", args: (b) => ({ p_ids: idsOf(b.ids) }) },
  revertir:    { rpc: "supplier_revert_change", args: (b) => ({ p_id: idOf(b.id) }) },
  vincular:    { rpc: "supplier_link_variant", args: (b) => ({ p_variant_id: idOf(b.variant_id), p_supplier_product_id: idOf(b.supplier_product_id) }) },
  excluir:     { rpc: "supplier_exclude_variant", args: (b) => ({ p_variant_id: idOf(b.variant_id), p_note: b.note == null ? null : String(b.note).slice(0, 200) }) },
  desvincular: { rpc: "supplier_unlink_variant", args: (b) => ({ p_variant_id: idOf(b.variant_id) }) },
  ignorar:     { rpc: "supplier_set_product_ignored", args: (b) => { if (typeof b.ignored !== "boolean") throw bad("Valor inválido."); return { p_id: idOf(b.id), p_ignored: b.ignored }; } },
  configurar:  { rpc: "supplier_update_settings", args: (b) => ({ p_auto_fetch: boolOrNull(b.auto_fetch), p_auto_apply: boolOrNull(b.auto_apply) }) },
};

async function readJson(req) {
  let raw = "";
  if (req.body != null) {
    if (typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
    raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : String(req.body);
  } else if (typeof req[Symbol.asyncIterator] === "function") {
    let size = 0;
    const chunks = [];
    for await (const c of req) {
      size += c.length;
      if (size > 64 * 1024) throw bad("Pedido demasiado grande.");
      chunks.push(c);
    }
    raw = Buffer.concat(chunks).toString("utf8");
  }
  if (!raw.trim()) return {};
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
    return v;
  } catch { throw bad("Pedido inválido."); }
}

async function handler(req, res, deps = {}) {
  res.setHeader("Cache-Control", "no-store");
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const header = String(req.headers.authorization ?? "");

  // Preview (y development) comparten la base con producción: ahí nunca se
  // consulta ni se escribe nada. Vercel define VERCEL_ENV en cada despliegue;
  // en local no existe y se permite (el servidor local usa una base aislada).
  // La protección de fondo es la clave del servidor, que Preview no tiene.
  if (env.VERCEL_ENV && env.VERCEL_ENV !== "production") {
    return send(res, 403, { error: "La sincronización solo funciona en el sitio publicado (producción), no en Preview." });
  }
  if (req.method !== "GET" && req.method !== "POST") return send(res, 405);

  const secretKey = env.SUPABASE_SECRET_KEY?.trim(), syncKey = env.SUPPLIER_SYNC_KEY?.trim();
  if (!secretKey || !syncKey || syncKey.length < 32 || (req.method === "GET" && !env.CRON_SECRET)) {
    console.error("sync-mayorista: falta CRON_SECRET, SUPABASE_SECRET_KEY o SUPPLIER_SYNC_KEY en Vercel.");
    return send(res, 503, { error: "Falta configurar el servidor (clave de sincronización)." });
  }
  if (!SECRET_FORMAT.test(secretKey) || !SECRET_FORMAT.test(syncKey)) {
    console.error("sync-mayorista: SUPABASE_SECRET_KEY o SUPPLIER_SYNC_KEY tiene caracteres inválidos: volvé a cargarla en Vercel.");
    return send(res, 503, { error: "Falta configurar el servidor (clave de sincronización)." });
  }
  const base = { url: deps.supabaseUrl ?? SUPABASE_URL, syncKey };
  const server = { apikey: secretKey, token: secretKey };

  let auth, trigger, body = {};
  if (req.method === "GET") {
    if (!safeEqual(header, `Bearer ${env.CRON_SECRET}`)) return send(res, 401);
    auth = server;
    trigger = "cron";
  } else {
    const m = header.match(/^Bearer ([A-Za-z0-9._-]{20,4096})$/);
    if (!m) return send(res, 401, { error: "Iniciá sesión en el panel." });
    auth = { apikey: deps.publishableKey ?? SUPABASE_PUBLISHABLE_KEY, token: m[1] };
    trigger = "manual";
    try { body = await readJson(req); } catch (err) { return send(res, 400, { error: err.message }); }
  }

  const msg = (err) => safeMessage(err, [syncKey, secretKey, env.CRON_SECRET, auth.token]);

  // Operaciones del panel: con la sesión del admin + la clave del servidor.
  const action = body.action ?? "consultar";
  if (action !== "consultar") {
    const op = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : null;
    if (!op) return send(res, 400, { error: "Operación desconocida." });
    let args;
    try { args = op.args(body); } catch (err) { return send(res, 400, { error: err.message }); }
    try {
      const data = await rpc(base, auth, op.rpc, args, fetchImpl);
      return send(res, 200, { data });
    } catch (err) {
      if (err.status === 401 || err.status === 403 || err.code === "42501") return send(res, 403, { error: err.code === "42501" ? err.message : "Solo administradores." });
      if (err.code === "22023" || err.code === "P0001") return send(res, 400, { error: err.message });
      console.error(`sync-mayorista: ${action} falló`, msg(err));
      return send(res, 502, { error: "No se pudo completar la operación." });
    }
  }

  // 1. La base autoriza y reserva la ejecución (nunca dos a la vez). Manual:
  //    con la sesión del admin; programada: con la clave secreta.
  let runId;
  try {
    const begin = await rpc(base, auth, "supplier_sync_begin", { p_trigger: trigger }, fetchImpl);
    if (begin?.skip) return send(res, 200, { skip: begin.skip, message: SKIP_TEXT[begin.skip] ?? begin.skip });
    runId = Number(begin?.run_id);
    if (!runId) throw new Error("Respuesta inesperada de la base.");
  } catch (err) {
    if (err.status === 401 || err.status === 403 || err.code === "42501") {
      return send(res, 403, { error: err.code === "42501" && err.message ? err.message : "Solo administradores." });
    }
    console.error("sync-mayorista: no se pudo iniciar", msg(err));
    return send(res, 502, { error: "No se pudo iniciar la consulta." });
  }

  // 2. Lectura del mayorista (solo HTTP).
  const catalog = await fetchCatalog({
    fetchImpl: deps.supplierFetch ?? fetchImpl,
    sleep: deps.sleep,
    now: deps.now,
    ua: env.SUPPLIER_SYNC_UA || undefined,
    budgetMs: deps.budgetMs ?? 100000,
  });
  const stats = { declared: catalog.declared, extracted: catalog.extracted ?? catalog.products.length, pages: catalog.pages, requests: catalog.requests };

  // 3. Registro en la base: SIEMPRE como servidor (nunca con la sesión del admin).
  try {
    if (!catalog.complete) {
      await rpc(base, server, "supplier_sync_fail", { p_run_id: runId, p_message: catalog.error, p_stats: { ...stats, incompleto: true } }, fetchImpl);
      console.error(`sync-mayorista: ejecución ${runId} sin cambios: ${catalog.error}`);
      return send(res, 200, { run_id: runId, status: "incompleto", message: catalog.error, ...stats });
    }
    const result = await rpc(base, server, "supplier_sync_finish", {
      p_run_id: runId,
      p_result: { declared: catalog.declared, pages: catalog.pages, requests: catalog.requests, products: catalog.products },
    }, fetchImpl);
    console.log(`sync-mayorista: ejecución ${runId} ${result?.status}: ${catalog.products.length}/${catalog.declared} productos, ${catalog.requests} pedidos`);
    return send(res, 200, { run_id: runId, status: result?.status, stats: result?.stats ?? null, ...stats });
  } catch (err) {
    console.error(`sync-mayorista: ejecución ${runId} no se pudo registrar`, msg(err));
    try {
      await rpc(base, server, "supplier_sync_fail", { p_run_id: runId, p_message: `No se pudo registrar: ${msg(err)}`, p_stats: stats }, fetchImpl);
    } catch { /* la base cierra sola las ejecuciones colgadas a los 10 minutos */ }
    return send(res, 502, { run_id: runId, status: "error", error: "No se pudo registrar la consulta." });
  }
}

module.exports = handler;
module.exports.safeEqual = safeEqual;
