// Cuentas corrientes: quién debe cuánto, cobros y deudas cargadas a mano.
// #/cuentas?tab=abiertas|saldadas. La misma información ve Patrimonik.
import { h, mount, normalizeText, toast } from "../ui.js";
import { icon } from "../icons.js";
import { listDebts, debtorOptions, createDebt, keyedOnce } from "../api/receivables.js";
import {
  money, totals, today, shortDate, payState, payBadge, receivableError, field, miniForm, FormError,
  requireAmount, amountInput, dateInput, noteInput, debtBody,
} from "./receivableUi.js";

export async function renderAccounts(view, query = {}) {
  const tab = query.tab === "saldadas" ? "saldadas" : "abiertas";
  const body = h("div", { class: "pane-stack" }, h("p", { class: "muted" }, "Cargando cuentas…"));
  const formSlot = h("div");
  const add = h("button", { type: "button", class: "btn-primary btn-sm" }, icon("plus"), "Nueva deuda");
  const tabs = h("nav", { class: "segmented", "aria-label": "Cuentas" },
    [["abiertas", "Con saldo"], ["saldadas", "Saldadas"]].map(([k, label]) => h("a", {
      href: `#/cuentas?tab=${k}`, class: k === tab ? "active" : "", "aria-current": k === tab ? "page" : null }, label)));
  const search = h("input", { type: "search", class: "input", placeholder: "Buscar por nombre o concepto…", "aria-label": "Buscar", value: query.q ?? "" });
  mount(view, h("div", { class: "page-header" }, h("h1", {}, "Cuentas corrientes"), add), formSlot, tabs, body);

  let debts = [];
  const openBodies = new Set();

  async function load() {
    try {
      debts = await listDebts(tab);
    } catch (err) {
      console.warn(err);
      add.hidden = true;
      mount(body, h("p", { class: "notice-warn" }, receivableError(err)));
      return;
    }
    draw();
  }

  const summary = h("div", { class: "customers-summary" });
  const list = h("div", { class: "pane-stack" });

  function draw() {
    const open = tab === "abiertas";
    const sum = (currency) => debts.filter((d) => d.currency === currency).reduce((n, d) => n + totals(d)[open ? "pending" : "paid"], 0);
    mount(summary, open ? [
      h("div", { class: "card" }, h("strong", {}, money(sum("ARS"))), h("span", { class: "muted" }, "pendiente de cobro")),
      sum("USD") ? h("div", { class: "card" }, h("strong", {}, money(sum("USD"), "USD")), h("span", { class: "muted" }, "pendiente en dólares")) : null,
      h("div", { class: "card" }, h("strong", {}, String(new Set(debts.map((d) => d.debtorId)).size)), h("span", { class: "muted" }, "deudores")),
    ] : null);
    paint();
    mount(body, summary, search, list);
  }

  function debtCard(debt) {
    const late = debt.due && debt.due < today() && totals(debt).pending > 0;
    const details = h("details", { class: "debt", open: openBodies.has(debt.id) },
      h("summary", {},
        h("span", { class: "debt-title" },
          h("strong", {}, debt.concept),
          h("small", { class: late ? "text-alert" : "muted" },
            shortDate(debt.date) + (debt.due ? ` · ${late ? "venció" : "vence"} ${shortDate(debt.due)}` : ""))),
        h("span", { class: "debt-side" },
          h("strong", {}, money(totals(debt).pending || debt.amount, debt.currency)),
          payBadge(payState(debt)))),
      debt.note ? h("p", { class: "muted" }, debt.note) : null,
      debt.order ? h("p", {}, h("a", { href: `#/pedidos/${debt.order.id}` }, `Ver el pedido ${debt.order.code} →`)) : null,
      debtBody(debt, load));
    details.addEventListener("toggle", () => { openBodies[details.open ? "add" : "delete"](debt.id); });
    return details;
  }

  function paint() {
    const q = normalizeText(search.value.trim());
    const people = new Map();   // por identificador: dos personas homónimas nunca se juntan
    for (const d of debts) {
      if (q && !normalizeText(`${d.debtor} ${d.concept}`).includes(q)) continue;
      if (!people.has(d.debtorId)) people.set(d.debtorId, []);
      people.get(d.debtorId).push(d);
    }
    const groups = [...people.values()];
    if (tab === "abiertas") groups.sort((a, b) => a[0].debtor.localeCompare(b[0].debtor, "es"));
    mount(list, groups.length ? groups.map((items) => {
      const owed = ["ARS", "USD"].map((c) => [c, items.filter((d) => d.currency === c).reduce((n, d) => n + totals(d).pending, 0)])
        .filter(([, n]) => n > 0).map(([c, n]) => money(n, c)).join(" + ");
      return h("section", { class: "panel" },
        h("div", { class: "panel-head" }, h("h2", {}, items[0].debtor), owed ? h("strong", {}, `Debe ${owed}`) : null),
        items.map(debtCard));
    }) : h("p", { class: "empty-box" }, q ? "Nada coincide con la búsqueda." : tab === "abiertas" ? "Nadie te debe nada." : "Todavía no hay cuentas saldadas."));
  }
  search.addEventListener("input", paint);

  // ---------- Nueva deuda ----------
  async function showForm() {
    let people;
    try { people = await debtorOptions(); } catch (err) { toast(receivableError(err), "error"); return; }
    const person = h("select", { class: "input" },
      h("option", { value: "" }, "Persona nueva"),
      people.map((p) => h("option", { value: p.id }, p.label + (p.email ? ` · ${p.email}` : ""))));
    const name = h("input", { type: "text", class: "input", maxlength: "160", autocomplete: "off" });
    const nameField = field("Nombre", name);
    const duplicate = h("input", { type: "checkbox" });
    const duplicateField = h("label", { class: "check-inline", hidden: true }, duplicate, " Es otra persona con el mismo nombre");
    const sameName = () => people.some((p) => normalizeText(p.name) === normalizeText(name.value.trim().replace(/\s+/g, " ")));
    const sync = () => {
      nameField.hidden = person.value !== "";
      duplicateField.hidden = person.value !== "" || !sameName();
    };
    person.addEventListener("change", sync);
    name.addEventListener("input", sync);
    const concept = h("input", { type: "text", class: "input", maxlength: "160", placeholder: "Ej. 2 kg de yerba" });
    const amount = amountInput();
    const currency = h("select", { class: "input" }, h("option", { value: "ARS" }, "Pesos"), h("option", { value: "USD" }, "Dólares"));
    const date = dateInput(today()), due = dateInput(""), note = noteInput("");
    const keyFor = keyedOnce();
    const close = () => { mount(formSlot); add.hidden = false; };

    add.hidden = true;
    mount(formSlot, h("section", { class: "panel" },
      h("div", { class: "panel-head" }, h("h2", {}, "Nueva deuda")),
      h("p", { class: "hint" }, "Para lo que no tiene pedido. No mueve stock. Si la deuda es de un pedido, marcala desde el pedido."),
      miniForm({
        fields: [field("¿Quién debe?", person), nameField, duplicateField, field("Concepto", concept), field("Importe", amount),
          field("Moneda", currency), field("Fecha", date), field("Vencimiento (opcional)", due), field("Nota (opcional)", note)],
        submit: "Guardar deuda", onCancel: close,
        onSubmit: async () => {
          const chosen = people.find((p) => p.id === person.value);
          if (!chosen && !name.value.trim()) throw new FormError("Escribí el nombre.");
          if (!chosen && sameName() && !duplicate.checked) {
            throw new FormError("Ya hay alguien con ese nombre: elegilo arriba o marcá que es otra persona.");
          }
          if (!concept.value.trim()) throw new FormError("Completá el concepto.");
          const d = {
            debtor: chosen ? chosen.name : name.value.trim(), debtorId: chosen ? Number(chosen.id) : null, newDebtor: !chosen && duplicate.checked,
            concept: concept.value.trim(), amount: requireAmount(amount), currency: currency.value, date: date.value, due: due.value || null, note: note.value.trim(),
          };
          await createDebt(d, keyFor(d));
          toast("Deuda registrada.");
          close();
          if (tab !== "abiertas") location.hash = "#/cuentas"; else await load();
        },
      })));
    sync();
    person.focus();
  }
  add.addEventListener("click", showForm);

  await load();
}
