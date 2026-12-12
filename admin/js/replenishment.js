// Cálculos del pedido de reposición: peso, bultos, costo y disponibilidad.
// Sin red ni pantalla: solo cuentas (los datos los trae api/stockTools.js).
import { gramsOf } from "./api/yerbas.js";
import { formatPrice } from "./ui.js";

export const MIN_GRAMS = 20000;      // mínimo del proveedor y peso de un bulto

const KG = new Intl.NumberFormat("es-AR", { maximumFractionDigits: 3 });
export const formatKg = (grams) => `${KG.format(grams / 1000)} kg`;

// Costos sumados en centavos enteros (sin errores de decimales).
const cents = (n) => Math.round(Number(n) * 100);
export const lineCost = (cost, quantity) => (cost == null ? null : (cents(cost) * quantity) / 100);

// El peso sale del nombre de NUESTRA presentación («500gr», «1kg»), nunca del
// dato de peso del mayorista. null = no se puede saber.
export const gramsOfVariant = (name) => gramsOf(name);

// 32.500 g → { missing: 0, full: 1, rest: 12500 }
export function bundles(grams) {
  return { missing: Math.max(MIN_GRAMS - grams, 0), full: Math.floor(grams / MIN_GRAMS), rest: grams % MIN_GRAMS };
}
export function bundlesText(grams) {
  const b = bundles(grams);
  if (b.missing) return `Faltan ${formatKg(b.missing)} para el mínimo de ${formatKg(MIN_GRAMS)}`;
  const full = `${b.full} ${b.full === 1 ? "bulto" : "bultos"}`;
  if (!b.rest) return `Equivale a ${full}`;
  return `Equivale a ${full} ${b.full === 1 ? "completo" : "completos"} + ${formatKg(b.rest)}`;
}

export const SOURCE_LABEL = {
  mayorista: "mayorista",
  ultimo: "estimado: último precio conocido",
  manual: "costo manual",
};

const DATE = new Intl.DateTimeFormat("es-AR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export const formatWhen = (v) => (v ? DATE.format(new Date(v)) : "—");

// Disponibilidad en el mayorista, lista para mostrar.
//   kind: ok | out (agotado) | unconfirmed (sin confirmar)
// «rep» = lo que devuelve loadReplenishment(); null = la base no tiene la función.
export function supplierAvailability(rep, variantId) {
  const r = rep?.byVariant.get(variantId);
  if (!r) return { kind: "unconfirmed", tone: "gray", text: "Mayorista: sin datos" };
  if (r.availability === "sin_vinculo") return { kind: "unconfirmed", tone: "gray", text: "Sin vinculación automática" };
  if (r.availability === "sin_datos") {
    return { kind: "unconfirmed", tone: "yellow", text: r.missing_since ? "Ya no aparece en el mayorista" : "Mayorista: todavía sin consultar" };
  }
  const old = rep.stale ? ` al ${formatWhen(rep.checkedAt)}` : "";
  if (r.availability === "agotado") return { kind: "out", tone: "red", text: `Agotada en el mayorista${old}` };
  return rep.stale
    ? { kind: "unconfirmed", tone: "yellow", text: `Disponible${old} (sin confirmar)` }
    : { kind: "ok", tone: "green", text: "Disponible en el mayorista" };
}

// lines: [{ quantity, grams, cost, source, kind }] → totales del pedido.
// Lo desconocido (costo o peso null) se cuenta aparte: nunca como cero.
export function orderTotals(lines) {
  const t = { units: 0, lines: 0, grams: 0, noGrams: 0, cost: 0, noCost: 0, noCostUnits: 0, out: 0, outLines: 0, unconfirmed: 0, unconfirmedLines: 0, estimated: 0 };
  let cost = 0, out = 0, unconfirmed = 0, estimated = 0;
  for (const l of lines) {
    if (!(l.quantity > 0)) continue;
    t.lines++; t.units += l.quantity;
    if (l.grams == null) t.noGrams++; else t.grams += l.grams * l.quantity;
    if (l.kind === "out") t.outLines++;
    if (l.kind === "unconfirmed") t.unconfirmedLines++;
    if (l.cost == null) { t.noCost++; t.noCostUnits += l.quantity; continue; }
    const c = cents(l.cost) * l.quantity;
    cost += c;
    if (l.kind === "out") out += c;
    if (l.kind === "unconfirmed") unconfirmed += c;
    if (l.source !== "mayorista") estimated += c;
  }
  return { ...t, cost: cost / 100, out: out / 100, unconfirmed: unconfirmed / 100, estimated: estimated / 100 };
}

// «$ 120.500», «$ 120.500 + lo que falta» o «Sin datos» si no se conoce ningún costo.
export function costText(t) {
  if (t.lines && t.noCost === t.lines) return "Sin datos";
  return `${formatPrice(t.cost)}${t.noCost ? " (incompleto)" : ""}`;
}
