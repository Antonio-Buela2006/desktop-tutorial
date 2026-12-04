/** Vendas a prazo, recebimentos, contas a receber e risco de atraso por cliente (spec 9.8). */
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agingBucket, paymentStatus, riskByCustomer } from "../core/receivables.js";
import { db } from "../db/client.js";
import { salesOrders } from "../db/schema.js";
import { signupCompany } from "./helpers.js";

const NOW = new Date("2026-06-15T10:00:00Z");

describe("cálculos", () => {
  it("estado de pagamento e antiguidade", () => {
    expect(paymentStatus({ dueDate: null, total: 100, amountPaid: 100 }, NOW).status).toBe("paid");
    expect(paymentStatus({ dueDate: "2026-06-30", total: 100, amountPaid: 0 }, NOW)).toEqual({ status: "open", outstanding: 100, daysOverdue: 0 });
    expect(paymentStatus({ dueDate: "2026-06-30", total: 100, amountPaid: 40 }, NOW).status).toBe("partial");
    expect(paymentStatus({ dueDate: "2026-06-15", total: 100, amountPaid: 0 }, NOW).status).toBe("open"); // vence hoje
    expect(paymentStatus({ dueDate: "2026-05-01", total: 100, amountPaid: 30 }, NOW)).toEqual({ status: "overdue", outstanding: 70, daysOverdue: 45 });
    expect([0, 1, 30, 31, 60, 61, 90, 91].map(agingBucket)).toEqual(["current", "d1_30", "d1_30", "d31_60", "d31_60", "d61_90", "d61_90", "d90_plus"]);
  });

  it("risco por cliente: pontual, atrasado, dívida antiga e sem histórico", () => {
    const paid = (c: string, due: string, on: string) => ({ customerId: c, dueDate: due, total: 10, amountPaid: 10, paidAt: new Date(on + "T12:00:00Z") });
    const r = riskByCustomer([
      paid("pontual", "2026-01-31", "2026-01-30"), paid("pontual", "2026-02-28", "2026-02-28"), paid("pontual", "2026-03-31", "2026-03-20"),
      paid("tardio", "2026-01-31", "2026-02-20"), paid("tardio", "2026-02-28", "2026-03-25"), paid("tardio", "2026-03-31", "2026-04-10"),
      { customerId: "devedor", dueDate: "2026-04-01", total: 50, amountPaid: 0, paidAt: null },
      paid("novo", "2026-03-31", "2026-03-31"),
    ], NOW);
    const by = Object.fromEntries(r.map((c) => [c.customerId, c]));
    expect(by.pontual).toMatchObject({ level: "low", onTime: 3, onTimeRate: 1, averageDaysLate: 0 });
    expect(by.tardio).toMatchObject({ level: "high", onTime: 0, averageDaysLate: 18 }); // (20 + 25 + 10) / 3
    expect(by.devedor).toMatchObject({ level: "high", overdueAmount: 50, maxDaysOverdue: 75 });
    expect(by.novo.level).toBe("unknown");
    expect(r[0].level).toBe("high"); // ordenado por gravidade
  });
});

describe("vendas a prazo", () => {
  it("criação, recebimentos parciais, regras e anulação", async () => {
    const t = await signupCompany({ plan: "professional", modules: ["crm", "inventory", "sales"] });
    const cust = (await t.client.post("/api/crm/customers", { name: "Cliente Prazo" })).body.id;
    const p = (await t.client.post("/api/inventory/products", { sku: "PZ-1", name: "Prazo", unitPrice: 100, initialStock: 50 })).body.id;
    const noCust = await t.client.post("/api/sales/orders", { lines: [{ productId: p, quantity: 1 }], dueDays: 30 });
    expect(noCust.body.error.code).toBe("CREDIT_SALE_NEEDS_CUSTOMER");
    const cash = (await t.client.post("/api/sales/orders", { lines: [{ productId: p, quantity: 1 }] })).body;
    expect(cash).toMatchObject({ dueDate: null, amountPaid: 100 });
    const credit = (await t.client.post("/api/sales/orders", { customerId: cust, lines: [{ productId: p, quantity: 3 }], dueDays: 30 })).body;
    expect(credit).toMatchObject({ amountPaid: 0, total: 300 });
    expect(credit.dueDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const pay = (amount: number, extra = {}) => t.client.post(`/api/sales/orders/${credit.id}/payments`, { amount, ...extra });
    expect((await t.client.post(`/api/sales/orders/${cash.id}/payments`, { amount: 1 })).body.error.code).toBe("NOT_A_CREDIT_SALE");
    expect((await pay(500)).body.error.code).toBe("PAYMENT_EXCEEDS_OUTSTANDING");
    expect((await pay(10, { paidOn: "2999-01-01" })).status).toBe(400);
    expect((await pay(120)).body.payment).toMatchObject({ status: "partial", outstanding: 180 });
    // com recebimentos já não pode ser anulada
    expect((await t.client.post(`/api/sales/orders/${credit.id}/cancel`, {})).body.error.code).toBe("SALE_HAS_PAYMENTS");
    const done = (await pay(180)).body;
    expect(done.payment.status).toBe("paid");
    expect(done.paidAt).not.toBeNull();
    expect((await pay(1)).body.error.code).toBe("ALREADY_PAID");
    expect((await t.client.get(`/api/sales/orders/${credit.id}/payments`)).body.map((x: any) => x.amount)).toEqual([120, 180]);
    // venda a prazo sem recebimentos pode ser anulada
    const c2 = (await t.client.post("/api/sales/orders", { customerId: cust, lines: [{ productId: p, quantity: 1 }], dueDays: 10 })).body;
    expect((await t.client.post(`/api/sales/orders/${c2.id}/cancel`, {})).status).toBe(200);
    // outra empresa não regista recebimentos
    const other = await signupCompany();
    expect((await other.client.post(`/api/sales/orders/${credit.id}/payments`, { amount: 1 })).status).toBe(404);
  });

  it("contas a receber por antiguidade, risco por cliente e assistente", async () => {
    const t = await signupCompany({ plan: "professional", modules: ["crm", "inventory", "sales"] });
    const before = (await t.client.get("/api/sales/receivables")).body;
    const cust = (await t.client.post("/api/crm/customers", { name: "Devedor Antigo" })).body.id;
    const p = (await t.client.post("/api/inventory/products", { sku: "PZ-2", name: "Prazo 2", unitPrice: 50, initialStock: 20 })).body.id;
    const s = (await t.client.post("/api/sales/orders", { customerId: cust, lines: [{ productId: p, quantity: 2 }], dueDays: 30 })).body;
    // simula o vencimento há 70 dias
    const due = new Date(Date.now() - 70 * 86_400_000).toISOString().slice(0, 10);
    await db.update(salesOrders).set({ dueDate: due }).where(eq(salesOrders.id, s.id));
    const rec = (await t.client.get("/api/sales/receivables")).body;
    expect(rec.overdue).toBeCloseTo(before.overdue + 100, 2);
    expect(rec.aging.d61_90).toBeCloseTo(before.aging.d61_90 + 100, 2);
    expect(rec.items.find((i: any) => i.id === s.id)).toMatchObject({ status: "overdue", daysOverdue: 70, customer: "Devedor Antigo" });
    const risk = (await t.client.get("/api/sales/customer-risk")).body;
    expect(risk.customers.find((c: any) => c.customerId === cust)).toMatchObject({ level: "high", name: "Devedor Antigo", overdueAmount: 100 });
    expect(risk.limitations.length).toBeGreaterThan(0);
    const chat = await t.client.post("/api/ai/chat", { message: "Que clientes pagam com atraso?" });
    expect(chat.body.toolCalls.map((c: any) => c.tool)).toContain("customer_payment_risk");
    expect(chat.body.answer).toContain("Devedor Antigo");
  });
});

describe("extrato de cliente", () => {
  it("lançamentos com saldo acumulado, totais, PDF e permissões", async () => {
    const { buildStatement } = await import("../core/receivables.js");
    const st = buildStatement(
      [
        { id: "a", number: "V-1", soldAt: new Date("2026-01-05T10:00:00Z"), total: 100, dueDate: "2026-02-04", amountPaid: 100, paidAt: new Date("2026-02-01T12:00:00Z"), status: "confirmed" },
        { id: "b", number: "V-2", soldAt: new Date("2026-02-10T10:00:00Z"), total: 50, dueDate: "2026-03-12", amountPaid: 20, paidAt: null, status: "confirmed" },
        { id: "c", number: "V-3", soldAt: new Date("2026-02-11T10:00:00Z"), total: 30, dueDate: null, amountPaid: 30, paidAt: new Date(), status: "confirmed" },
        { id: "d", number: "V-4", soldAt: new Date("2026-02-12T10:00:00Z"), total: 999, dueDate: "2026-03-12", amountPaid: 0, paidAt: null, status: "canceled" },
      ],
      [{ saleId: "a", amount: 100, paidOn: "2026-02-01", note: "Transferência" }, { saleId: "b", amount: 20, paidOn: "2026-03-01", note: "" }],
      new Date("2026-04-01T00:00:00Z"),
    );
    expect(st.entries.map((e) => [e.ref, e.debit, e.credit, e.balance])).toEqual([["V-1", 100, 0, 100], ["V-1", 0, 100, 0], ["V-2", 50, 0, 50], ["V-2", 0, 20, 30]]);
    expect(st.totals).toEqual({ cashSales: 30, cashSalesCount: 1, creditSales: 150, received: 120, outstanding: 30, overdue: 30 });

    const t = await signupCompany({ plan: "professional", modules: ["crm", "inventory", "sales"] });
    const cust = (await t.client.post("/api/crm/customers", { name: "Cliente Extrato" })).body.id;
    const p = (await t.client.post("/api/inventory/products", { sku: "EXT-1", name: "Extrato", unitPrice: 40, initialStock: 10 })).body.id;
    const s = (await t.client.post("/api/sales/orders", { customerId: cust, lines: [{ productId: p, quantity: 2 }], dueDays: 15 })).body;
    await t.client.post(`/api/sales/orders/${s.id}/payments`, { amount: 30, note: "Numerário" });
    const r = await t.client.get(`/api/crm/customers/${cust}/statement`);
    expect(r.body.customer.name).toBe("Cliente Extrato");
    expect(r.body.totals).toMatchObject({ creditSales: 80, received: 30, outstanding: 50, overdue: 0 });
    expect(r.body.entries.at(-1)).toMatchObject({ kind: "payment", credit: 30, balance: 50, description: "Numerário" });
    const { getApp } = await import("./helpers.js");
    const pdf = await (await getApp()).inject({ method: "GET", url: `/api/crm/customers/${cust}/statement.pdf`, headers: { cookie: t.client.cookie } });
    expect(pdf.statusCode).toBe(200);
    expect(pdf.rawPayload.subarray(0, 4).toString()).toBe("%PDF");
    // sem permissão de vendas, não há extrato; outra empresa não vê o cliente
    const { addMember } = await import("./helpers.js");
    const hr = await addMember(t.client, ["gestor_rh"]);
    expect((await hr.client.get(`/api/crm/customers/${cust}/statement`)).status).toBe(403);
    const other = await signupCompany({ plan: "professional", modules: ["crm", "inventory", "sales"] });
    expect((await other.client.get(`/api/crm/customers/${cust}/statement`)).status).toBe(404);
    // o dashboard mostra o valor em aberto
    const d = (await t.client.get("/api/dashboard")).body;
    expect(d.sales.receivablesOpen).toBeGreaterThanOrEqual(50);
  });
});
