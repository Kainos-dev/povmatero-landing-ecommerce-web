// Bloque «Pago» de un pedido. Independiente de la entrega y del stock: acá solo
// se anota si está pagado, pago en parte o fiado. Nada se anota solo.
import { h, mount, normalizeText, toast } from "../ui.js";
import { orderDebt, debtorOptions, registerOrderPayment, unregisterOrder, syncOrderAmount, keyedOnce, isMissing } from "../api/receivables.js";
import {
  money, totals, today, payState, payBadge, receivableError, field, miniForm, FormError,
  requireAmount, amountInput, dateInput, noteInput, debtBody,
} from "./receivableUi.js";
import { isExpired, orderLabel } from "../api/orders.js";

const CHOICES = [["pagado", "Pagado", "btn-primary"], ["parcial", "Pagó una parte", "btn-ghost"], ["fiado", "Queda fiado", "btn-ghost"]];

// Aviso al cancelar a mano un pedido (o anular una venta) con pago o deuda anotados.
export function cancelWarning(orderId) {
  const box = h("div");
  orderDebt(orderId).then((debt) => {
    if (!debt?.active) return;
    const { paid, pending } = totals(debt);
    mount(box, h("p", { class: "notice-warn" },
      `Tiene ${money(paid)} cobrados y ${money(pending)} pendientes. Al cancelarlo, la deuda deja de figurar; los cobros quedan en el historial. Si devolvés plata, anulá el cobro.`));
  }).catch((err) => { if (!isMissing(err)) console.warn(err); });
  return box;
}

// onOrderChange: anotar o quitar un pago cambia si la reserva vence (se redibuja el pedido).
export function paymentPanel(order, onOrderChange) {
  const panel = h("section", { class: "panel", hidden: true });
  const cancelled = order.status === "cancelado" || isExpired(order);
  const total = Math.round(Number(order.total) * 100);

  async function load() {
    let debt;
    try {
      debt = await orderDebt(order.id);
    } catch (err) {
      if (isMissing(err)) return;   // sin la migración, el pedido se ve como siempre
      console.warn(err);
      panel.hidden = false;
      mount(panel, h("p", { class: "notice-warn" }, receivableError(err)));
      return;
    }
    // Quitada por error (sin cobros vigentes): vuelve a «sin registrar».
    const registered = debt && (debt.active || (cancelled && debt.payments.some((p) => !p.voided)));
    if (cancelled && !registered) { panel.hidden = true; return; }
    panel.hidden = false;
    if (registered) drawDebt(debt);
    else drawChoices();
  }

  const head = (badge) => h("div", { class: "panel-head" }, h("h2", {}, "Pago"), badge);

  function drawDebt(debt) {
    const { paid, pending } = totals(debt);
    const notes = [];
    if (!debt.active) {
      notes.push(h("p", { class: "notice-warn" }, `El pedido está cancelado y tiene ${money(paid)} cobrados. Si devolviste la plata, anulá el cobro.`));
    } else if (debt.orderTotal !== debt.amount) {
      const sync = h("button", { type: "button", class: "btn-ghost btn-sm" }, `Actualizar a ${money(debt.orderTotal)}`);
      sync.addEventListener("click", async () => {
        sync.disabled = true;
        try { await syncOrderAmount(order.id); toast("Importe actualizado."); await load(); }
        catch (err) { toast(receivableError(err), "error"); sync.disabled = false; }
      });
      notes.push(h("div", { class: "notice-warn" }, h("span", {}, `El total del pedido cambió a ${money(debt.orderTotal)} y acá figura ${money(debt.amount)}.`), h("div", {}, sync)));
    }
    if (debt.active && order.kind === "yerbas" && order.status === "pendiente") {
      notes.push(h("p", { class: "hint" }, "La reserva ya no vence: sigue apartando el stock hasta que lo marques «Listo» o lo canceles a mano."));
    }
    let undo = null;
    if (debt.active && paid === 0) {
      undo = h("button", { type: "button", class: "link-btn" }, "Lo marqué por error: quitar");
      undo.addEventListener("click", async () => {
        undo.disabled = true;
        try { await unregisterOrder(order.id); toast("Se quitó el registro de pago."); await onOrderChange(); }
        catch (err) { toast(receivableError(err), "error"); undo.disabled = false; }
      });
    }
    mount(panel,
      head(debt.active ? payBadge(payState(debt)) : null),
      h("p", { class: "muted" }, "A nombre de ", h("a", { href: `#/cuentas?tab=${pending ? "abiertas" : "saldadas"}&q=${encodeURIComponent(debt.debtor)}` }, debt.debtor)),
      notes,
      debtBody(debt, load),
      undo);
  }

  function drawChoices() {
    const slot = h("div");
    mount(panel,
      head(h("span", { class: "badge" }, "Sin registrar")),
      h("p", { class: "muted" }, "Todavía no anotaste cómo se pagó. No genera deuda hasta que lo marques."),
      h("div", { class: "actions" }, CHOICES.map(([mode, label, cls]) =>
        h("button", { type: "button", class: `${cls} btn-sm`, onclick: () => confirm(mode, slot) }, label))),
      slot);
  }

  async function confirm(mode, slot) {
    let people;
    try { people = await debtorOptions(); } catch (err) { toast(receivableError(err), "error"); return; }
    const name = (order.customer_name || order.customer_email || "").trim().replace(/\s+/g, " ");
    // ¿Hay alguien más anotado con el mismo nombre? Entonces se elige a mano.
    const same = people.filter((p) => name && normalizeText(p.name) === normalizeText(name) && p.customerId !== order.customer_id
      && !(order.customer_id && p.registered));
    const own = order.customer_id ? people.find((p) => p.customerId === order.customer_id) : null;
    let person = null;
    if (!own && same.length) {
      person = h("select", { class: "input" },
        h("option", { value: "?" }, "Elegí…"),
        same.map((p) => h("option", { value: p.id }, `Es la misma persona que «${p.label}»`)),
        h("option", { value: "" }, order.customer_id ? "No: anotarlo según su cuenta" : "No: es otra persona"));
    }
    const amount = mode === "parcial" ? amountInput() : null;
    const date = mode === "fiado" ? null : dateInput(today(), today());
    const due = mode === "pagado" ? null : dateInput("");
    const note = noteInput(mode === "fiado" ? "Ej. paga a fin de mes" : "Efectivo, transferencia…");
    const keyFor = keyedOnce();
    const question = {
      pagado: `¿Registrar que se cobró el total (${money(total)})?`,
      parcial: `¿Cuánto cobraste del total de ${money(total)}? El resto queda como deuda.`,
      fiado: `¿Anotar ${money(total)} como deuda de ${name || "este cliente"}?`,
    }[mode];
    mount(slot, h("div", { class: "confirm-box" },
      h("strong", {}, question),
      miniForm({
        fields: [
          person ? field("Ya hay alguien con ese nombre", person) : null,
          amount ? field("Importe cobrado", amount) : null,
          date ? field("Fecha del cobro", date) : null,
          due ? field("Vence (opcional)", due) : null,
          field("Nota (opcional)", note),
        ].filter(Boolean),
        submit: { pagado: "Sí, está pagado", parcial: "Guardar pago parcial", fiado: "Sí, queda fiado" }[mode],
        onCancel: () => mount(slot),
        onSubmit: async () => {
          if (person?.value === "?") throw new FormError("Elegí si es la misma persona o no.");
          const paid = amount ? requireAmount(amount) : null;
          if (paid != null && paid >= total) throw new FormError("Si cobraste todo, usá «Pagado».");
          const p = {
            mode, amount: paid, date: date?.value || null, due: due?.value || null, note: note.value.trim(),
            debtorId: person?.value ? Number(person.value) : null, newDebtor: person ? person.value === "" : false,
          };
          await registerOrderPayment(order.id, p, keyFor(p));
          toast(`Pedido ${orderLabel(order)}: ${mode === "pagado" ? "pago registrado" : mode === "parcial" ? "pago parcial registrado" : "quedó fiado"}.`);
          await onOrderChange();
        },
      })));
    (person ?? amount ?? slot.querySelector("button[type=submit]"))?.focus();
  }

  load();
  return panel;
}
