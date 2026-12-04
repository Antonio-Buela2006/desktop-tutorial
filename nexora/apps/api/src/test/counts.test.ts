/** Inventário físico: esperado no início, contagem, diferenças, segregação, movimentos durante a contagem. */
import { describe, expect, it } from "vitest";
import { variances } from "../modules/counts.routes.js";
import { addMember, getApp, signupCompany } from "./helpers.js";

describe("diferenças", () => {
  it("só linhas contadas; faltas, sobras e valor ao custo", () => {
    const v = variances([
      { productId: "a", sku: "A", name: "A", expected: 10, counted: 8, unitCost: 5 },
      { productId: "b", sku: "B", name: "B", expected: 4, counted: 7, unitCost: 2 },
      { productId: "c", sku: "C", name: "C", expected: 3, counted: 3, unitCost: 1 },
      { productId: "d", sku: "D", name: "D", expected: 9, counted: null, unitCost: 1 },
    ]);
    expect(v).toMatchObject({ counted: 3, total: 4, withDifference: 2, shortageUnits: 2, surplusUnits: 3, netValue: -4 });
    expect(v.rows.map((r) => [r.sku, r.diff])).toEqual([["A", -2], ["B", 3]]);
  });
});

describe("contagem de stock", () => {
  it("ciclo completo com segregação, vendas durante a contagem e folha às cegas", async () => {
    const t = await signupCompany({ plan: "professional", modules: ["crm", "inventory", "sales"] });
    const a = (await t.client.post("/api/inventory/products", { sku: "CNT-A", name: "Contar A", unitPrice: 10, unitCost: 6, initialStock: 20 })).body.id;
    const b = (await t.client.post("/api/inventory/products", { sku: "CNT-B", name: "Contar B", unitPrice: 5, initialStock: 5 })).body.id;
    const c = await t.client.post("/api/inventory/counts", { branchId: null, productIds: [a, b], note: "Fim do mês" });
    expect(c.status).toBe(200);
    expect(c.body).toMatchObject({ number: "IC-00001", status: "open" });
    expect(c.body.lines.map((l: any) => [l.sku, l.expected, l.counted])).toEqual([["CNT-A", 20, null], ["CNT-B", 5, null]]);
    // só uma contagem aberta por localização
    expect((await t.client.post("/api/inventory/counts", { branchId: null })).body.error.code).toBe("COUNT_ALREADY_OPEN");
    // folha de contagem às cegas
    const app = await getApp();
    const pdf = await app.inject({ method: "GET", url: `/api/inventory/counts/${c.body.id}/sheet.pdf`, headers: { cookie: t.client.cookie } });
    expect(pdf.rawPayload.subarray(0, 4).toString()).toBe("%PDF");
    // venda de 2 unidades de A durante a contagem
    expect((await t.client.post("/api/sales/orders", { lines: [{ productId: a, quantity: 2 }] })).status).toBe(200);
    // contado: A tinha 17 quando se contou (faltavam 3 face aos 20 esperados), B 6 (sobra 1)
    const counter = await addMember(t.client, ["gestor_stock"]);
    const counted = await counter.client.req("PUT", `/api/inventory/counts/${c.body.id}/lines`, { lines: [{ productId: a, counted: 17 }, { productId: b, counted: 6 }] });
    expect(counted.body.summary).toMatchObject({ counted: 2, withDifference: 2, shortageUnits: 3, surplusUnits: 1, netValue: -13 });
    // quem contou não aplica
    const self = await counter.client.post(`/api/inventory/counts/${c.body.id}/apply`, {});
    expect(self.body.error.code).toBe("SEGREGATION_OF_DUTIES");
    const applied = await t.client.post(`/api/inventory/counts/${c.body.id}/apply`, {});
    expect(applied.body.status).toBe("applied");
    expect(applied.body.adjusted).toEqual([{ sku: "CNT-A", expected: 20, counted: 17, applied: -3 }, { sku: "CNT-B", expected: 5, counted: 6, applied: 1 }]);
    const stock = (await t.client.get("/api/inventory/products?q=Contar")).body.items;
    // A: 20 − 2 vendidas − 3 em falta = 15 (a venda não é contada a dobrar); B: 5 + 1 = 6
    expect(Object.fromEntries(stock.map((p: any) => [p.sku, p.stockQty]))).toEqual({ "CNT-A": 15, "CNT-B": 6 });
    expect((await t.client.post(`/api/inventory/counts/${c.body.id}/apply`, {})).status).toBe(409);
    expect((await counter.client.req("PUT", `/api/inventory/counts/${c.body.id}/lines`, { lines: [{ productId: a, counted: 1 }] })).body.error.code).toBe("COUNT_CLOSED");
    const audit = (await t.client.get("/api/audit?pageSize=50")).body.items.find((e: any) => e.action === "stock_count.applied");
    expect(audit.metadata.netValue).toBe(-13);
    // depois de aplicada, pode abrir-se nova contagem; cancelamento
    const c2 = (await t.client.post("/api/inventory/counts", { branchId: null })).body;
    expect((await t.client.post(`/api/inventory/counts/${c2.id}/cancel`, {})).body.status).toBe("canceled");
  });

  it("não deixa a localização negativa, respeita unidades e isolamento", async () => {
    const t = await signupCompany({ plan: "professional", modules: ["crm", "inventory", "sales"] });
    const lda = (await t.client.post("/api/company/branches", { code: "LDA", name: "Luanda" })).body.id;
    const p = (await t.client.post("/api/inventory/products", { sku: "CNT-N", name: "Neg", unitPrice: 1, initialStock: 10 })).body.id;
    await t.client.post("/api/inventory/transfers", { productId: p, fromBranchId: null, toBranchId: lda, quantity: 4, reason: "Abastecer" });
    const c = (await t.client.post("/api/inventory/counts", { branchId: lda, productIds: [p] })).body;
    expect(c.lines[0].expected).toBe(4);
    const mgr = await addMember(t.client, ["gestor_stock"]);
    await mgr.client.req("PUT", `/api/inventory/counts/${c.id}/lines`, { lines: [{ productId: p, counted: 0 }] });
    // entretanto vendem-se as 4 unidades da unidade: a falta de 4 já não pode ser retirada
    await t.client.post("/api/sales/orders", { branchId: lda, lines: [{ productId: p, quantity: 4 }] });
    const r = await t.client.post(`/api/inventory/counts/${c.id}/apply`, {});
    expect(r.body.adjusted[0]).toMatchObject({ applied: 0 });
    // utilizador restrito a outra unidade não vê a contagem; outra empresa também não
    const bgl = (await t.client.post("/api/company/branches", { code: "BGL", name: "Benguela" })).body.id;
    const other = await addMember(t.client, ["gestor_stock"]);
    await t.client.put(`/api/company/users/${other.membershipId}/branches`, { branchIds: [bgl] });
    expect((await other.client.get(`/api/inventory/counts/${c.id}`)).status).toBe(404);
    expect((await other.client.post("/api/inventory/counts", { branchId: null })).status).toBe(403);
    const foreign = await signupCompany();
    expect((await foreign.client.get(`/api/inventory/counts/${c.id}`)).status).toBe(404);
  });
});
