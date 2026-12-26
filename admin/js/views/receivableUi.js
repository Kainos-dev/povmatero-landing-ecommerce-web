// Piezas compartidas de cuentas corrientes (sección y detalle del pedido).
import { h, mount, errorMessage, toast } from "../ui.js";
import { keyedOnce, payDebt, voidPayment, deleteDebt } from "../api/receivables.js";

const MONEY = Object.fromEntries(["ARS", "USD"].map((c) => [c, new Intl.NumberFormat("es-AR", {
  style: "currency", currency: c, minimumFractionDigits: 0, maximumFractionDigits: 2 })]));
export const money = (cents, currency = "ARS") => MONEY[currency].format(cents / 100);

// «5.000,50», «5000,5» o «5000.50» → centavos. null si no es un importe válido.
export function parseAmount(text) {
  let s = String(text ?? "").replace(/[$\s]|US\$|USD|ARS/gi, "");
  if (s.includes(",")) s = s.replace(/\./g, "").replace(",", ".");
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const cents = Math.round(Number(s) * 100);
  return cents > 0 && cents <= 1e12 ? cents : null;
}
export const amountText = (cents) => (cents / 100).toFixed(cents % 100 ? 2 : 0).replace(".", ",");

export function today() {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
export const shortDate = (iso) => (iso ? iso.split("-").reverse().join("/") : "—");

export function totals(debt) {
  const paid = debt.payments.filter((p) => !p.voided).reduce((n, p) => n + p.amount, 0);
  return { paid, pending: Math.max(0, debt.amount - paid), over: Math.max(0, paid - debt.amount) };
}
export function payState(debt) {
  const { paid, pending } = totals(debt);
  return pending === 0 ? "pagado" : paid > 0 ? "parcial" : "pendiente";
}
const STATE = { pagado: ["Pagado", "badge-ok"], parcial: ["Pago parcial", "badge-warn"], pendiente: ["Pago pendiente", "badge-error"] };
export const payBadge = (state) => h("span", { class: `badge ${STATE[state][1]}` }, STATE[state][0]);

// Rechazos de la base ya escritos para mostrar.
export function receivableError(err) {
  if (err?.code === "P0001" && err.hint) return err.message;
  if (err?.code === "PGRST202") return "Falta aplicar la migración 20261226000000_receivables.sql.";
  return errorMessage(err);
}

export const field = (label, control, hint) => h("label", { class: "field" }, h("span", {}, label), control,
  hint ? h("small", { class: "hint" }, hint) : null);

// Formulario genérico: valida, guarda y muestra el rechazo sin perder lo escrito.
export function miniForm({ fields, submit, onSubmit, onCancel, cls = "btn-primary btn-sm" }) {
  const error = h("p", { class: "form-error", role: "alert", hidden: true });
  const ok = h("button", { type: "submit", class: cls }, submit);
  const form = h("form", { class: "debt-form", novalidate: true },
    h("div", { class: "debt-fields" }, fields), error,
    h("div", { class: "actions" }, ok, onCancel ? h("button", { type: "button", class: "btn-ghost btn-sm", onclick: onCancel }, "Cancelar") : null));
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (ok.disabled) return;
    error.hidden = true;
    ok.disabled = true;
    ok.textContent = "Guardando…";
    try {
      await onSubmit();
    } catch (err) {
      console.warn(err);
      error.textContent = err instanceof FormError ? err.message : receivableError(err);
      error.hidden = false;
    }
    ok.disabled = false;
    ok.textContent = submit;
  });
  return form;
}
export class FormError extends Error {}
export function requireAmount(input) {
  const cents = parseAmount(input.value);
  if (cents == null) throw new FormError("Escribí un importe mayor que cero (ej. 5.000 o 1250,50).");
  return cents;
}

export const amountInput = (value) => h("input", { type: "text", class: "input", inputmode: "decimal", autocomplete: "off", value: value == null ? "" : amountText(value) });
export const dateInput = (value, max) => h("input", { type: "date", class: "input", value: value ?? "", max });
export const noteInput = (placeholder) => h("input", { type: "text", class: "input", maxlength: "300", placeholder });

// Saldo, cobros e historial de una deuda. onChange() recarga la pantalla.
export function debtBody(debt, onChange) {
  const box = h("div", { class: "debt-body" });
  const slot = h("div");
  const { paid, pending, over } = totals(debt);
  const keyFor = keyedOnce();

  async function act(task, message, button) {
    button.disabled = true;
    try {
      await task();
      toast(message);
      await onChange();
    } catch (err) {
      console.warn(err);
      toast(receivableError(err), "error");
      button.disabled = false;
    }
  }
  function confirm(question, yesLabel, task, message) {
    const yes = h("button", { type: "button", class: "btn-primary btn-danger-solid btn-sm" }, yesLabel);
    yes.addEventListener("click", () => act(task, message, yes));
    mount(slot, h("div", { class: "confirm-box confirm-danger" }, h("strong", {}, question),
      h("div", { class: "actions" }, yes, h("button", { type: "button", class: "btn-ghost btn-sm", onclick: () => mount(slot) }, "No"))));
  }
  function showPay() {
    const amount = amountInput(pending), date = dateInput(today(), today()), note = noteInput("Efectivo, transferencia…");
    mount(slot, miniForm({
      fields: [field(`Importe cobrado (${debt.currency})`, amount, "Viene cargado el saldo: cambialo si es un pago parcial."), field("Fecha", date), field("Nota (opcional)", note)],
      submit: "Guardar cobro", onCancel: () => mount(slot),
      onSubmit: async () => {
        const p = { amount: requireAmount(amount), date: date.value, note: note.value.trim() };
        await payDebt(debt.id, p, keyFor(p));
        toast("Cobro registrado.");
        await onChange();
      },
    }));
    amount.focus();
  }

  const history = debt.payments.length ? h("details", { class: "debt-history" },
    h("summary", {}, `Historial de cobros (${debt.payments.length})`),
    h("ul", {}, debt.payments.map((p) => h("li", { class: p.voided ? "is-voided" : "" },
      h("span", { class: "debt-pay-text" },
        h("strong", {}, money(p.amount, debt.currency)),
        h("small", { class: "muted" }, [shortDate(p.date), p.note, p.source === "patrimonik" ? "desde Patrimonik" : null, p.voided ? "ANULADO" : null].filter(Boolean).join(" · "))),
      p.voided ? null : h("button", { type: "button", class: "btn-ghost btn-sm btn-danger",
        onclick: () => confirm(`¿Anular el cobro de ${money(p.amount, debt.currency)}? Queda en el historial como anulado.`, "Sí, anular",
          () => voidPayment(debt.id, p.id, keyFor(["void", p.id])), "Cobro anulado.") }, "Anular"))))) : null;

  const buttons = [];
  if (debt.active && pending > 0) buttons.push(h("button", { type: "button", class: "btn-primary btn-sm", onclick: showPay }, "Registrar cobro"));
  if (debt.active && debt.kind === "manual" && !debt.payments.length) {
    buttons.push(h("button", { type: "button", class: "btn-ghost btn-sm btn-danger",
      onclick: () => confirm("¿Eliminar esta deuda? Usalo solo si la cargaste por error.", "Sí, eliminar",
        () => deleteDebt(debt.id, keyFor(["delete", debt.id])), "Deuda eliminada.") }, "Eliminar"));
  }

  mount(box,
    h("dl", { class: "debt-sums" },
      h("div", {}, h("dt", {}, "Total"), h("dd", {}, money(debt.amount, debt.currency))),
      h("div", {}, h("dt", {}, "Cobrado"), h("dd", {}, money(paid, debt.currency))),
      h("div", {}, h("dt", {}, "Pendiente"), h("dd", {}, money(pending, debt.currency)))),
    over && debt.active ? h("p", { class: "notice-warn" }, `Se cobró ${money(over, debt.currency)} de más que el total.`) : null,
    buttons.length ? h("div", { class: "actions" }, buttons) : null,
    slot,
    history);
  return box;
}
