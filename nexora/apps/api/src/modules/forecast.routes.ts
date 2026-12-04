/**
 * Previsões fora do assistente (estatística determinística, sem consumo de créditos de IA):
 * rutura de stock e tesouraria. As mesmas funções servem as ferramentas da IA.
 */
import type { FastifyInstance } from "fastify";
import type { RouteSchemas } from "../core/openapi.js";
import { z } from "zod";
import { authorize, requireCtx } from "../core/context.js";
import { parse } from "../core/http.js";
import { cashflowData, stockCoverData } from "../ai/tools.js";

export async function forecastRoutes(app: FastifyInstance) {
  app.get("/api/inventory/stock-forecast", async (req) => {
    const ctx = requireCtx(req);
    authorize(ctx, "inventory.view");
    const { days } = parse(getInventoryStockForecastQuery, req.query);
    return stockCoverData(ctx, days);
  });

  app.get("/api/finance/cashflow-forecast", async (req) => {
    const ctx = requireCtx(req);
    authorize(ctx, "finance.view");
    const { months } = parse(getFinanceCashflowForecastQuery, req.query);
    return cashflowData(ctx, 12, months);
  });
}

/* ------------------------------------------------------------------ */
/* Esquemas de entrada por rota (validação acima; documentação OpenAPI em core/openapi.ts) */
/* ------------------------------------------------------------------ */

/** GET /api/inventory/stock-forecast — parâmetros de consulta. */
export const getInventoryStockForecastQuery = z.object({ days: z.coerce.number().int().min(14).max(365).default(90) });
/** GET /api/finance/cashflow-forecast — parâmetros de consulta. */
export const getFinanceCashflowForecastQuery = z.object({ months: z.coerce.number().int().min(1).max(6).default(3) });

export const routeSchemas: RouteSchemas = {
  "GET /api/inventory/stock-forecast": { query: getInventoryStockForecastQuery },
  "GET /api/finance/cashflow-forecast": { query: getFinanceCashflowForecastQuery },
};
