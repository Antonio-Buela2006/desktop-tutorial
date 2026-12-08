/**
 * Inventário físico (contagem de stock) por localização.
 * Criar regista a quantidade esperada de cada produto; quem conta introduz as quantidades; outra pessoa
 * revê as diferenças e aplica-as numa operação auditada (segregação de funções, como nas guias).
 * As diferenças são calculadas face ao esperado no início: movimentos feitos durante a contagem
 * (por exemplo, vendas) não são contados a dobrar.
 */
import type { FastifyInstance } from "fastify";
import type { RouteSchemas } from "../core/openapi.js";
import { and, count, desc, eq, inArray, isNull, or, sql as dsql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { branches, products, stockCounts, type StockCountLine } from "../db/schema.js";
import { audit } from "../core/audit.js";
import { auditBase, authorize, requireCtx, resolveBranchForWrite, type Ctx } from "../core/context.js";
import { AppError, forbidden, notFound } from "../core/errors.js";
import { pageQuery, parse, uuidParam } from "../core/http.js";
import { applyMove, availableAt, lockProduct } from "../core/inventory.js";
import { buildCountSheetPdf, docLocale } from "../core/documents.js";

const inScope = (ctx: Ctx, branchId: string | null) => !ctx.branchScope || (!!branchId && ctx.branchScope.includes(branchId));
const scopeCondition = (ctx: Ctx) => (ctx.branchScope ? inArray(stockCounts.branchId, ctx.branchScope) : undefined);

/** Diferenças por linha contada: unidades e valor ao custo (ou ao preço, se não houver custo). */
export function variances(lines: StockCountLine[]) {
  const counted = lines.filter((l) => l.counted !== null);
  const rows = counted.map((l) => ({ ...l, diff: (l.counted as number) - l.expected, value: Math.round(((l.counted as number) - l.expected) * l.unitCost * 100) / 100 }));
  return {
    counted: counted.length,
    total: lines.length,
    withDifference: rows.filter((r) => r.diff !== 0).length,
    shortageUnits: rows.filter((r) => r.diff < 0).reduce((a, r) => a - r.diff, 0),
    surplusUnits: rows.filter((r) => r.diff > 0).reduce((a, r) => a + r.diff, 0),
    netValue: Math.round(rows.reduce((a, r) => a + r.value, 0) * 100) / 100,
    rows: rows.filter((r) => r.diff !== 0),
  };
}

async function load(ctx: Ctx, id: string) {
  const [c] = await db.select().from(stockCounts).where(and(eq(stockCounts.id, id), eq(stockCounts.tenantId, ctx.tenant.id), scopeCondition(ctx)));
  if (!c) throw notFound();
  return c;
}

export async function countRoutes(app: FastifyInstance) {
  app.get("/api/inventory/counts", async (req) => {
    const ctx = requireCtx(req);
    authorize(ctx, "inventory.view");
    const q = parse(getInventoryCountsQuery, req.query);
    const where = and(eq(stockCounts.tenantId, ctx.tenant.id), scopeCondition(ctx), q.status ? eq(stockCounts.status, q.status) : undefined);
    const rows = await db.select().from(stockCounts).where(where).orderBy(desc(stockCounts.createdAt)).limit(q.pageSize).offset((q.page - 1) * q.pageSize);
    const [{ n }] = await db.select({ n: count() }).from(stockCounts).where(where);
    return { items: rows.map(({ lines, ...c }) => ({ ...c, summary: variances(lines) })), total: n };
  });

  app.get("/api/inventory/counts/:id", async (req) => {
    const ctx = requireCtx(req);
    authorize(ctx, "inventory.view");
    const c = await load(ctx, parse(uuidParam, req.params).id);
    return { ...c, summary: variances(c.lines) };
  });

  app.post("/api/inventory/counts", async (req) => {
    const ctx = requireCtx(req);
    authorize(ctx, "inventory.adjust");
    const body = parse(postInventoryCountsBody, req.body);
    if (ctx.branchScope && !body.branchId) throw forbidden("Sem acesso ao armazém central.", "BRANCH_OUT_OF_SCOPE");
    const branchId = body.branchId ? await resolveBranchForWrite(ctx, body.branchId) : null;
    return db.transaction(async (tx) => {
      // Uma contagem aberta por localização, para não haver diferenças aplicadas duas vezes.
      const [open] = await tx.select({ number: stockCounts.number }).from(stockCounts)
        .where(and(eq(stockCounts.tenantId, ctx.tenant.id), eq(stockCounts.status, "open"), branchId ? eq(stockCounts.branchId, branchId) : isNull(stockCounts.branchId)));
      if (open) throw new AppError(409, "COUNT_ALREADY_OPEN", `Já existe uma contagem aberta nesta localização (${open.number}).`);
      const prods = await tx.select().from(products).where(and(eq(products.tenantId, ctx.tenant.id), isNull(products.deletedAt), body.productIds?.length ? inArray(products.id, body.productIds) : undefined));
      if (!prods.length) throw new AppError(400, "NO_PRODUCTS", "Não há produtos para contar.");
      const lines: StockCountLine[] = [];
      for (const p of prods.sort((a, b) => a.sku.localeCompare(b.sku)))
        lines.push({ productId: p.id, sku: p.sku, name: p.name, expected: await availableAt(tx, p, branchId), counted: null, unitCost: p.unitCost || p.unitPrice });
      await tx.execute(dsql`select pg_advisory_xact_lock(hashtext(${"count:" + ctx.tenant.id}))`);
      const [{ n }] = await tx.select({ n: count() }).from(stockCounts).where(eq(stockCounts.tenantId, ctx.tenant.id));
      const [c] = await tx.insert(stockCounts).values({ tenantId: ctx.tenant.id, number: `IC-${String(n + 1).padStart(5, "0")}`, branchId, lines, note: body.note, createdBy: ctx.membership.id }).returning();
      await audit({ ...auditBase(ctx), action: "stock_count.created", entityType: "stock_count", entityId: c.id, summary: `Contagem ${c.number} aberta (${lines.length} produtos).` }, tx);
      return c;
    });
  });

  /** Regista quantidades contadas (null limpa); pode ser feito em várias vezes enquanto estiver aberta. */
  app.put("/api/inventory/counts/:id/lines", async (req) => {
    const ctx = requireCtx(req);
    authorize(ctx, "inventory.adjust");
    const { id } = parse(uuidParam, req.params);
    const body = parse(putInventoryCountsIdLinesBody, req.body);
    return db.transaction(async (tx) => {
      const [c] = await tx.select().from(stockCounts).where(and(eq(stockCounts.id, id), eq(stockCounts.tenantId, ctx.tenant.id), scopeCondition(ctx))).for("update");
      if (!c) throw notFound();
      if (c.status !== "open") throw new AppError(409, "COUNT_CLOSED", "Esta contagem já não está aberta.");
      const given = new Map(body.lines.map((l) => [l.productId, l.counted]));
      for (const pid of given.keys()) if (!c.lines.some((l) => l.productId === pid)) throw new AppError(400, "BAD_REQUEST", "Produto que não consta da contagem.");
      const lines = c.lines.map((l) => (given.has(l.productId) ? { ...l, counted: given.get(l.productId)! } : l));
      const [u] = await tx.update(stockCounts).set({ lines, countedBy: ctx.membership.id }).where(eq(stockCounts.id, id)).returning();
      return { ...u, summary: variances(u.lines) };
    });
  });

  /** Aplica as diferenças: outra pessoa que não quem contou (segregação de funções). */
  app.post("/api/inventory/counts/:id/apply", async (req) => {
    const ctx = requireCtx(req);
    authorize(ctx, "inventory.adjust");
    const { id } = parse(uuidParam, req.params);
    const c0 = await load(ctx, id);
    if (!inScope(ctx, c0.branchId)) throw forbidden("A localização está fora do seu âmbito.", "BRANCH_OUT_OF_SCOPE");
    if (c0.countedBy === ctx.membership.id || (!c0.countedBy && c0.createdBy === ctx.membership.id))
      throw forbidden("Quem contou não pode aplicar a própria contagem (segregação de funções).", "SEGREGATION_OF_DUTIES");
    return db.transaction(async (tx) => {
      const [claimed] = await tx.update(stockCounts).set({ status: "applied", appliedBy: ctx.membership.id, appliedAt: new Date() })
        .where(and(eq(stockCounts.id, id), eq(stockCounts.status, "open"))).returning();
      if (!claimed) throw new AppError(409, "COUNT_CLOSED", "Esta contagem já não está aberta.");
      const v = variances(claimed.lines);
      if (!v.counted) throw new AppError(400, "NOTHING_COUNTED", "Nenhum produto foi contado.");
      const adjusted: { sku: string; expected: number; counted: number; applied: number }[] = [];
      for (const r of v.rows) {
        const p = await lockProduct(tx, ctx.tenant.id, r.productId).catch(() => null);
        if (!p) continue; // produto eliminado entretanto
        // Diferença face ao esperado no início; nunca deixa a localização negativa.
        const available = await availableAt(tx, p, claimed.branchId);
        const delta = Math.max(r.diff, -available);
        if (delta !== 0) await applyMove(tx, { tenantId: ctx.tenant.id, product: p, branchId: claimed.branchId, delta, reason: `Inventário ${claimed.number}`, refType: "stock_count", refId: claimed.id, createdBy: ctx.membership.id });
        adjusted.push({ sku: r.sku, expected: r.expected, counted: r.counted as number, applied: delta });
      }
      await audit({
        ...auditBase(ctx),
        action: "stock_count.applied",
        entityType: "stock_count",
        entityId: claimed.id,
        summary: `Contagem ${claimed.number} aplicada: ${v.withDifference} diferença(s), faltas ${v.shortageUnits} un., sobras ${v.surplusUnits} un., valor líquido ${v.netValue}.`,
        metadata: { adjusted, netValue: v.netValue },
      }, tx);
      return { ...claimed, summary: v, adjusted };
    });
  });

  app.post("/api/inventory/counts/:id/cancel", async (req) => {
    const ctx = requireCtx(req);
    authorize(ctx, "inventory.adjust");
    const { id } = parse(uuidParam, req.params);
    await load(ctx, id);
    const [c] = await db.update(stockCounts).set({ status: "canceled" }).where(and(eq(stockCounts.id, id), eq(stockCounts.tenantId, ctx.tenant.id), eq(stockCounts.status, "open"))).returning();
    if (!c) throw new AppError(409, "COUNT_CLOSED", "Esta contagem já não está aberta.");
    await audit({ ...auditBase(ctx), action: "stock_count.canceled", entityType: "stock_count", entityId: id, summary: `Contagem ${c.number} cancelada.` });
    return c;
  });

  /** Folha de contagem em PDF, sem as quantidades esperadas (contagem às cegas). */
  app.get("/api/inventory/counts/:id/sheet.pdf", async (req, reply) => {
    const ctx = requireCtx(req);
    authorize(ctx, "inventory.view", "export");
    const c = await load(ctx, parse(uuidParam, req.params).id);
    const [b] = c.branchId ? await db.select({ name: branches.name }).from(branches).where(eq(branches.id, c.branchId)) : [];
    const loc = b?.name ?? (ctx.user.locale === "en" ? "Central warehouse" : "Armazém central");
    const pdf = await buildCountSheetPdf(c, { company: ctx.tenant.legalName || ctx.tenant.name, location: loc }, docLocale(ctx.user.locale));
    reply.header("content-type", "application/pdf").header("content-disposition", `attachment; filename="contagem-${c.number}.pdf"`).header("cache-control", "private, no-store");
    return pdf;
  });
}

/* ------------------------------------------------------------------ */
/* Esquemas de entrada por rota (validação acima; documentação OpenAPI em core/openapi.ts) */
/* ------------------------------------------------------------------ */

/** GET /api/inventory/counts — parâmetros de consulta. */
export const getInventoryCountsQuery = pageQuery.extend({ status: z.enum(["open", "applied", "canceled"]).optional() });
/** POST /api/inventory/counts — corpo. */
export const postInventoryCountsBody = z.object({ branchId: z.string().uuid().nullable(), productIds: z.array(z.string().uuid()).max(2000).optional(), note: z.string().trim().max(300).default("") });
/** PUT /api/inventory/counts/:id/lines — corpo. */
export const putInventoryCountsIdLinesBody = z.object({ lines: z.array(z.object({ productId: z.string().uuid(), counted: z.number().int().min(0).max(1e9).nullable() })).min(1).max(2000) });

export const routeSchemas: RouteSchemas = {
  "GET /api/inventory/counts": { query: getInventoryCountsQuery },
  "GET /api/inventory/counts/:id": { params: uuidParam },
  "POST /api/inventory/counts": { body: postInventoryCountsBody },
  "PUT /api/inventory/counts/:id/lines": { params: uuidParam, body: putInventoryCountsIdLinesBody },
  "POST /api/inventory/counts/:id/apply": { params: uuidParam },
  "POST /api/inventory/counts/:id/cancel": { params: uuidParam },
  "GET /api/inventory/counts/:id/sheet.pdf": { params: uuidParam },
};
