// Cuentas corrientes (panel). Todo pasa por funciones de la base que verifican
// que seas admin (migración 20261226). Importes en centavos enteros.
// Registrar o anular cobros no cambia el estado del pedido ni el stock.
import { supabase } from "/js/lib/supabaseClient.js";

async function rpc(name, args) {
  const { data, error } = await supabase.rpc(name, args);
  if (error) throw error;
  return data;
}

// Todavía no está la migración: el resto del panel sigue funcionando igual.
export const isMissing = (err) => err?.code === "PGRST202";

export const listDebts = async (estado, limit = 1000) => (await rpc("receivable_list", { p_estado: estado, p_limit: limit })).debts;
export const orderDebt = async (orderId) => (await rpc("receivable_list", { p_order_id: orderId })).debts[0] ?? null;
export const orderPaymentStates = () => rpc("receivable_order_states", {});
export const debtorOptions = async () => (await rpc("receivable_debtors", { p_limit: 5000 })).debtors
  .sort((a, b) => a.label.localeCompare(b.label, "es"));

export const createDebt = (d, key) => rpc("receivable_create", {
  p_debtor: d.debtor, p_concept: d.concept, p_amount: d.amount, p_currency: d.currency, p_date: d.date, p_due: d.due,
  p_note: d.note, p_debtor_id: d.debtorId, p_new_debtor: d.newDebtor, p_key: key,
});
export const payDebt = (debt, p, key) => rpc("receivable_pay", { p_debt: debt, p_amount: p.amount, p_date: p.date, p_note: p.note, p_key: key });
export const voidPayment = (debt, payment, key) => rpc("receivable_void_payment", { p_debt: debt, p_payment: payment, p_key: key });
export const deleteDebt = (debt, key) => rpc("receivable_delete", { p_debt: debt, p_key: key });
export const registerOrderPayment = (orderId, p, key) => rpc("receivable_order_payment", {
  p_order_id: orderId, p_mode: p.mode, p_amount: p.amount, p_date: p.date, p_note: p.note, p_due: p.due,
  p_debtor_id: p.debtorId, p_new_debtor: p.newDebtor, p_key: key,
});
export const unregisterOrder = (orderId) => rpc("receivable_unregister_order", { p_order_id: orderId });
export const syncOrderAmount = (orderId) => rpc("receivable_sync_amount", { p_order_id: orderId });

// La misma operación reintentada (respuesta perdida, doble toque) usa la misma
// clave y no se duplica; si cambian los datos, es una operación nueva.
export function keyedOnce() {
  let last = null, key = null;
  return (payload) => {
    const now = JSON.stringify(payload ?? null);
    if (now !== last) { last = now; key = crypto.randomUUID(); }
    return key;
  };
}
