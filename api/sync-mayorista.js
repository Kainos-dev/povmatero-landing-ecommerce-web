// Consulta del catálogo del mayorista y registro en Povmatero.
//
//   GET  con «Authorization: Bearer <CRON_SECRET>»  → tarea diaria (Vercel Cron).
//        Usa SUPABASE_SECRET_KEY. Si la consulta automática está desactivada en
//        el panel, o ya corrió bien hoy, no consulta nada.
//   POST con «Authorization: Bearer <sesión de un admin>» → «Consultar ahora»
//        desde el panel. La base verifica que sea admin ANTES de pedir nada al
//        mayorista (supplier_sync_begin); como mucho una cada 2 minutos.
//
// Esta función solo LEE al mayorista y entrega el catálogo a la base
// (supplier_sync_finish). La base decide todo lo demás: propuestas, alertas,
// variación > 25 %, precios manuales y, si está activada, la aplicación
// automática. Si el catálogo está incompleto o falla, no cambia nada.
// Nunca toca stock, nombres, imágenes ni descripciones.
//
// Variables (Vercel): CRON_SECRET, SUPABASE_SECRET_KEY (ya existen).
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
      headers: { apikey: auth.apikey, Authorization: `Bearer ${auth.token}`, "Content-Type": "application/json" },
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

function send(res, status, body) {
  res.statusCode = status;
  if (body !== undefined) {
    res.setHeader("Content-Type", "application/json");
    return res.end(JSON.stringify(body));
  }
  return res.end();
}

async function handler(req, res, deps = {}) {
  res.setHeader("Cache-Control", "no-store");
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const base = { url: deps.supabaseUrl ?? SUPABASE_URL };
  const header = String(req.headers.authorization ?? "");

  // Preview (y development) comparten la base con producción: ahí nunca se
  // consulta ni se registra nada. Vercel define VERCEL_ENV en cada despliegue;
  // en local no existe y se permite (el servidor local usa una base aislada).
  if (env.VERCEL_ENV && env.VERCEL_ENV !== "production") {
    return send(res, 403, { error: "La sincronización solo funciona en el sitio publicado (producción), no en Preview." });
  }

  let auth, trigger;
  if (req.method === "GET") {
    const secret = env.CRON_SECRET, key = env.SUPABASE_SECRET_KEY;
    if (!secret || !key) {
      console.error("sync-mayorista: falta CRON_SECRET o SUPABASE_SECRET_KEY en Vercel.");
      return send(res, 503);
    }
    if (!safeEqual(header, `Bearer ${secret}`)) return send(res, 401);
    auth = { apikey: key, token: key };
    trigger = "cron";
  } else if (req.method === "POST") {
    const m = header.match(/^Bearer ([A-Za-z0-9._-]{20,4096})$/);
    if (!m) return send(res, 401, { error: "Iniciá sesión en el panel." });
    auth = { apikey: deps.publishableKey ?? SUPABASE_PUBLISHABLE_KEY, token: m[1] };
    trigger = "manual";
  } else {
    return send(res, 405);
  }

  // 1. La base autoriza y reserva la ejecución (nunca dos a la vez).
  let runId;
  try {
    const begin = await rpc(base, auth, "supplier_sync_begin", { p_trigger: trigger }, fetchImpl);
    if (begin?.skip) return send(res, 200, { skip: begin.skip, message: SKIP_TEXT[begin.skip] ?? begin.skip });
    runId = Number(begin?.run_id);
    if (!runId) throw new Error("Respuesta inesperada de la base.");
  } catch (err) {
    if (err.status === 401 || err.status === 403 || err.code === "42501") {
      return send(res, 403, { error: "Solo administradores." });
    }
    console.error("sync-mayorista: no se pudo iniciar", String(err?.message ?? err).slice(0, 200));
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

  // 3. Registro en la base.
  try {
    if (!catalog.complete) {
      await rpc(base, auth, "supplier_sync_fail", { p_run_id: runId, p_message: catalog.error, p_stats: { ...stats, incompleto: true } }, fetchImpl);
      console.error(`sync-mayorista: ejecución ${runId} sin cambios: ${catalog.error}`);
      return send(res, 200, { run_id: runId, status: "incompleto", message: catalog.error, ...stats });
    }
    const result = await rpc(base, auth, "supplier_sync_finish", {
      p_run_id: runId,
      p_result: { declared: catalog.declared, pages: catalog.pages, requests: catalog.requests, products: catalog.products },
    }, fetchImpl);
    console.log(`sync-mayorista: ejecución ${runId} ${result?.status}: ${catalog.products.length}/${catalog.declared} productos, ${catalog.requests} pedidos`);
    return send(res, 200, { run_id: runId, status: result?.status, stats: result?.stats ?? null, ...stats });
  } catch (err) {
    console.error(`sync-mayorista: ejecución ${runId} no se pudo registrar`, String(err?.message ?? err).slice(0, 200));
    try {
      await rpc(base, auth, "supplier_sync_fail", { p_run_id: runId, p_message: `No se pudo registrar: ${String(err?.message ?? err).slice(0, 200)}`, p_stats: stats }, fetchImpl);
    } catch { /* la base cierra sola las ejecuciones colgadas a los 10 minutos */ }
    return send(res, 502, { run_id: runId, status: "error", error: "No se pudo registrar la consulta." });
  }
}

module.exports = handler;
module.exports.safeEqual = safeEqual;
