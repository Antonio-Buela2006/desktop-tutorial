/** Otimizações de desempenho das contas a receber: os atalhos em SQL dão os mesmos resultados que o cálculo completo. */
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { salesOrders } from "../db/schema.js";
import { customerRisk, receivables, receivablesTotals } from "../core/receivables.js";
import { signupCompany } from "./helpers.js";

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

describe("contas a receber: totais em SQL e risco de um só cliente", () => {
  it("coincidem com o cálculo completo, incluindo vencimento hoje, ontem, parciais, pagas e anuladas", async () => {
    const t = await signupCompany({ plan: "professional", modules: ["crm", "inventory", "sales"] });
    const a = (await t.client.post("/api/crm/customers", { name: "Cliente A" })).body.id;
    const b = (await t.client.post("/api/crm/customers", { name: "Cliente B" })).body.id;
    const p = (await t.client.post("/api/inventory/products", { sku: "RT-1", name: "Produto", unitPrice: 33.33, initialStock: 100 })).body.id;
    const base = await receivables(t.tenantId); // a demonstração já traz vendas a prazo fictícias
    const sale = async (customerId: string, qty: number, dueOffset: number) => {
      const s = (await t.client.post("/api/sales/orders", { customerId, lines: [{ productId: p, quantity: qty }], dueDays: 30 })).body;
      await db.update(salesOrders).set({ dueDate: day(dueOffset) }).where(eq(salesOrders.id, s.id));
      return s;
    };
    await sale(a, 1, 0); // vence hoje: em dívida, não vencida
    await sale(a, 2, -1); // venceu ontem: vencida
    const partial = await sale(b, 3, -40);
    await t.client.post(`/api/sales/orders/${partial.id}/payments`, { amount: 50 });
    const paid = await sale(b, 1, -10);
    await t.client.post(`/api/sales/orders/${paid.id}/payments`, { amount: 33.33 });
    const canceled = await sale(a, 1, -5);
    await t.client.post(`/api/sales/orders/${canceled.id}/cancel`, {});
    await t.client.post("/api/sales/orders", { lines: [{ productId: p, quantity: 1 }] }); // pronto pagamento

    const full = await receivables(t.tenantId);
    const fast = await receivablesTotals(t.tenantId);
    expect(fast).toEqual({ total: full.total, overdue: full.overdue });
    expect(full.total - base.total).toBeCloseTo(33.33 + 66.66 + (99.99 - 50), 2);
    expect(full.overdue - base.overdue).toBeCloseTo(66.66 + (99.99 - 50), 2);
    expect(full.items.some((i) => i.id === paid.id)).toBe(false);

    const dash = (await t.client.get("/api/dashboard")).body.sales;
    expect([dash.receivablesOpen, dash.receivablesOverdue]).toEqual([full.total, full.overdue]);

    const all = await customerRisk(t.tenantId);
    for (const c of [a, b]) expect((await customerRisk(t.tenantId, undefined, new Date(), "pt", c)).customers).toEqual(all.customers.filter((x) => x.customerId === c));
  });
});
