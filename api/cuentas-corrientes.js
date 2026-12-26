// API privada de cuentas corrientes para Patrimonik (contrato v1, POVMATERO.md).
//
//   GET  ?estado=abiertas|saldadas&limite=50
//   GET  ?recurso=deudores[&q=texto][&id=12][&despues=<nextAfter>][&limite=100]
//        → {version, updatedAt, debtors:[{id, name, label, registered, openDebts, pending:{ARS,USD}}], nextAfter}
//        Incluye a quienes ya no deben nada.
//   POST «crear» acepta "debtorId" (de esa lista): suma la deuda a esa persona y
//        "debtor" deja de ser necesario. Sin debtorId, un nombre ya anotado se
//        rechaza (409 deudor_repetido) en vez de duplicar o unir.
//   POST {action: "crear" | "pagar" | "anular-pago" | "eliminar", ...} + Idempotency-Key: <uuid>
//   Siempre con «Authorization: Bearer <PATRIMONIK_API_TOKEN>».
//
// Servidor a servidor (sin CORS): el token nunca llega a un navegador. El panel
// de Povmatero NO usa este endpoint; llama a las mismas funciones de la base
// con la sesión del admin. Importes en centavos enteros.
//
// Variables (Vercel, Production): PATRIMONIK_API_TOKEN (40+ caracteres, el mismo
// que en Patrimonik) y SUPABASE_SECRET_KEY (ya existe).
"use strict";
const crypto = require("crypto");

const SUPABASE_URL = "https://gubrehbalkfvzwsndbcv.supabase.co";
const RPC_TIMEOUT_MS = 5000;   // Patrimonik espera como mucho 6 s (lectura) y 8 s (escritura)
const MAX_BODY = 8 * 1024;
const MIN_TOKEN = 40;

// Rechazos de la base (hint) → código HTTP. El resto de los rechazos propios es 422.
const STATUS = { deudor_no_existe: 404, no_encontrada: 404, excede_saldo: 409, deuda_cancelada: 409, tiene_cobros: 409, no_manual: 409, deudor_repetido: 409, clave_reutilizada: 409 };

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  return res.end(JSON.stringify(body));
}
const reject = (res, status, code, message) => send(res, status, { error: { code, message } });

// Comparación en tiempo constante, sin revelar el largo del token.
function sameToken(header, token) {
  const hash = (s) => crypto.createHash("sha256").update(s).digest();
  return crypto.timingSafeEqual(hash(String(header ?? "")), hash(`Bearer ${token}`));
}

class Invalid extends Error {}
const need = (condition, message) => { if (!condition) throw new Invalid(message); };
const str = (v, name, max, required = true) => {
  if ((v === null || v === undefined) && !required) return "";
  need(typeof v === "string" && v.length <= max && (!required || v.trim() !== ""), `Revisá el campo «${name}».`);
  return v;
};
const cents = (v) => { need(Number.isSafeInteger(v) && v > 0 && v <= 1e12, "El importe tiene que ser un número entero de centavos mayor que cero."); return v; };
const debtorId = (v) => {
  const n = typeof v === "string" && /^[1-9][0-9]{0,14}$/.test(v) ? Number(v) : v;
  need(Number.isSafeInteger(n) && n > 0, "El identificador del deudor no es válido.");
  return n;
};
const day = (v) => {
  need(typeof v === "string" && /^20\d\d-\d\d-\d\d$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v), "Ingresá una fecha válida.");
  return v;
};

const ACTIONS = {
  crear: ["receivable_create", (b) => ({
    ...(b.debtorId === undefined || b.debtorId === null ? {} : { p_debtor_id: debtorId(b.debtorId) }),
    p_debtor: str(b.debtor, "deudor", 170, b.debtorId === undefined || b.debtorId === null), p_concept: str(b.concept, "concepto", 160), p_amount: cents(b.amount),
    p_currency: str(b.currency, "moneda", 3), p_date: day(b.date), p_due: b.due ? day(b.due) : null,
  })],
  pagar: ["receivable_pay", (b) => ({ p_debt: str(b.debt, "deuda", 64), p_amount: cents(b.amount), p_date: day(b.date), p_note: str(b.note, "nota", 300, false) })],
  "anular-pago": ["receivable_void_payment", (b) => ({ p_debt: str(b.debt, "deuda", 64), p_payment: str(b.payment, "cobro", 64) })],
  eliminar: ["receivable_delete", (b) => ({ p_debt: str(b.debt, "deuda", 64) })],
};

async function readJson(req) {
  let raw = "";
  if (req.body != null) {
    if (typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
    raw = String(req.body);
    need(raw.length <= MAX_BODY, "Pedido demasiado grande.");
  } else {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      need(size <= MAX_BODY, "Pedido demasiado grande.");
      chunks.push(c);
    }
    raw = Buffer.concat(chunks).toString("utf8");
  }
  let value = null;
  try { value = JSON.parse(raw); } catch { /* se informa abajo */ }
  need(value && typeof value === "object" && !Array.isArray(value), "Pedido inválido.");
  return value;
}

async function handler(req, res, deps = {}) {
  res.setHeader("Cache-Control", "no-store");
  const env = deps.env ?? process.env;
  const token = env.PATRIMONIK_API_TOKEN?.trim();
  const secret = env.SUPABASE_SECRET_KEY?.trim();

  // Preview comparte la base con producción: ahí no se atiende.
  if (env.VERCEL_ENV && env.VERCEL_ENV !== "production") return reject(res, 403, "solo_produccion", "Disponible solo en el sitio publicado.");
  if (!token || token.length < MIN_TOKEN || !secret || !/^[\x21-\x7e]+$/.test(token + secret)) {
    console.error("cuentas-corrientes: falta PATRIMONIK_API_TOKEN (40+ caracteres) o SUPABASE_SECRET_KEY.");
    return reject(res, 503, "sin_configurar", "La conexión no está configurada en Povmatero.");
  }
  if (!sameToken(req.headers.authorization, token)) return reject(res, 401, "no_autorizado", "No autorizado.");
  if (req.method !== "GET" && req.method !== "POST") return reject(res, 405, "metodo", "Método no permitido.");

  let name, args;
  try {
    const query = new URL(req.url, "http://localhost").searchParams;
    if (req.method === "GET" && query.has("recurso")) {
      need(query.get("recurso") === "deudores", "Recurso desconocido.");
      const limite = query.get("limite") ?? "100";
      need(/^[0-9]{1,4}$/.test(limite) && Number(limite) >= 1, "El límite no es válido.");
      name = "receivable_debtors";
      args = {
        p_limit: Math.min(Number(limite), 200),
        p_query: str(query.get("q"), "q", 170, false) || null,
        p_id: query.has("id") ? debtorId(query.get("id")) : null,
        p_after: query.has("despues") ? debtorId(query.get("despues")) : 0,
      };
    } else if (req.method === "GET") {
      const estado = query.get("estado") ?? "abiertas";
      const limite = query.get("limite") ?? "50";
      need(estado === "abiertas" || estado === "saldadas", "El estado tiene que ser «abiertas» o «saldadas».");
      need(/^[0-9]{1,4}$/.test(limite) && Number(limite) >= 1, "El límite no es válido.");
      name = "receivable_list";
      args = { p_estado: estado, p_limit: Math.min(Number(limite), 200) };
    } else {
      const key = String(req.headers["idempotency-key"] ?? "");
      need(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key), "Falta la clave de idempotencia (UUID).");
      const body = await readJson(req);
      need(typeof body.action === "string" && Object.hasOwn(ACTIONS, body.action), "Operación desconocida.");
      const [rpc, build] = ACTIONS[body.action];
      name = rpc;
      args = { ...build(body), p_key: key };
    }
  } catch (err) {
    if (err instanceof Invalid) return reject(res, 400, "datos_invalidos", err.message);
    throw err;
  }

  try {
    const response = await (deps.fetchImpl ?? fetch)(`${deps.supabaseUrl ?? SUPABASE_URL}/rest/v1/rpc/${name}`, {
      method: "POST",
      headers: { apikey: secret, Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    const data = await response.json().catch(() => null);
    if (response.ok && data) return send(res, 200, req.method === "GET" ? data : { ok: true });
    if (data?.code === "P0001" && data.hint) return reject(res, STATUS[data.hint] ?? 422, data.hint, data.message);
    console.error(`cuentas-corrientes: ${name} falló (${response.status} ${data?.code ?? ""})`);
  } catch (err) {
    console.error(`cuentas-corrientes: ${name} falló`, err?.name ?? "error");   // nunca el mensaje: puede traer encabezados
  }
  return reject(res, 502, "error_interno", "Povmatero no pudo completar la operación.");
}

module.exports = handler;
