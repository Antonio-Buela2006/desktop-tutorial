/** Documentação OpenAPI (spec §12.4): completa, coerente com as rotas e com as permissões verificadas no código. */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getApp } from "./helpers.js";
import { ROUTE_CATALOG } from "../core/openapi-catalog.js";

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const routeFiles = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.startsWith("test")).map((f) => path.join(src, f));

/** Rotas declaradas no código e as permissões das chamadas `authorize` de cada uma (por leitura do código-fonte). */
function routesInSource() {
  const out = new Map<string, Set<string>>();
  for (const f of routeFiles) {
    const text = readFileSync(f, "utf8");
    const re = /app\.(get|post|put|patch|delete)\(\s*"([^"]+)"/g;
    const found = [...text.matchAll(re)];
    found.forEach((m, i) => {
      const seg = text.slice(m.index!, i + 1 < found.length ? found[i + 1].index : undefined).split("\n/* ----")[0];
      const perms = new Set([...seg.matchAll(/authorize\(ctx,\s*"([^"]+)"/g)].map((x) => x[1]));
      out.set(`${m[1].toUpperCase()} ${m[2]}`, perms);
    });
  }
  return out;
}

describe("documentação OpenAPI", () => {
  it("cada rota tem entrada no catálogo, sem entradas a mais, e as permissões coincidem com o código", () => {
    const code = routesInSource();
    expect(code.size).toBeGreaterThan(150);
    const missing = [...code.keys()].filter((k) => !ROUTE_CATALOG[k]);
    const stale = Object.keys(ROUTE_CATALOG).filter((k) => !code.has(k));
    expect(missing, "rotas sem entrada em core/openapi-catalog.ts").toEqual([]);
    expect(stale, "entradas do catálogo sem rota").toEqual([]);
    const mismatched = [...code].filter(([k, perms]) => [...perms].sort().join(",") !== [...(ROUTE_CATALOG[k].permissions ?? [])].sort().join(","));
    expect(mismatched.map(([k, p]) => `${k}: código [${[...p]}] ≠ catálogo [${ROUTE_CATALOG[k].permissions}]`)).toEqual([]);
  });

  it("documento completo: resumos, grupos, segurança, parâmetros e corpos derivados dos esquemas Zod", async () => {
    const app = await getApp();
    const res = await app.inject({ method: "GET", url: "/api/docs/json" });
    expect(res.statusCode).toBe(200);
    const doc = res.json();
    expect(doc.openapi).toBe("3.0.3");
    const ops = Object.entries(doc.paths as Record<string, Record<string, any>>).flatMap(([p, v]) => Object.entries(v).map(([m, o]) => ({ key: `${m.toUpperCase()} ${p}`, o })));
    expect(ops.length).toBeGreaterThan(150);
    // Nada que dependa do dia da geração (o ficheiro versionado é comparado na CI).
    expect(JSON.stringify(doc)).not.toContain(new Date().toISOString().slice(0, 10));
    // Rotas internas ficam fora.
    expect(doc.paths["/api/metrics"]).toBeUndefined();
    for (const { key, o } of ops) {
      expect(o.summary, key).toBeTruthy();
      expect(o.tags?.length, key).toBe(1);
      expect(o.operationId, key).toMatch(/^[a-z][A-Za-z0-9]+$/);
      expect(o.responses?.["400"], key).toBeTruthy();
    }
    expect(new Set(ops.map((x) => x.o.operationId)).size).toBe(ops.length);

    const sale = doc.paths["/api/sales/orders"].post;
    expect(sale.tags).toEqual(["Vendas"]);
    expect(sale.security).toEqual([{ session: [], csrf: [] }]);
    expect(sale.description).toContain("`sales.create`");
    const body = sale.requestBody.content["application/json"].schema;
    expect(body.required).toContain("lines");
    expect(body.properties.dueDays).toMatchObject({ type: "integer", minimum: 1, maximum: 365 });
    expect(body.properties.lines.items.properties.productId).toMatchObject({ type: "string", format: "uuid" });

    const list = doc.paths["/api/sales/orders"].get;
    const names = list.parameters.filter((p: any) => p.in === "query").map((p: any) => p.name);
    expect(names).toEqual(expect.arrayContaining(["page", "pageSize", "q", "sort", "dir"]));
    expect(list.parameters.find((p: any) => p.name === "pageSize").schema).toMatchObject({ maximum: 100 });

    const pay = doc.paths["/api/sales/orders/{id}/payments"].post;
    expect(pay.parameters.find((p: any) => p.in === "path" && p.name === "id")).toBeTruthy();
    expect(pay.requestBody.content["application/json"].schema.required).toEqual(["amount"]);

    expect(doc.paths["/api/health"].get.security).toEqual([]);
    expect(doc.paths["/api/webhooks/payments/{provider}"].post.security).toEqual([{ webhookSignature: [] }]);
    expect(doc.paths["/api/admin/tenants"].get.security).toEqual([{ platformSession: [] }]);
    expect(doc.components.securitySchemes.csrf).toMatchObject({ in: "header", name: "x-nexora-csrf" });

    const withBody = ops.filter((x) => x.o.requestBody).length;
    const writes = ops.filter((x) => /^(POST|PUT|PATCH)/.test(x.key)).length;
    expect(withBody / writes).toBeGreaterThan(0.6);
  });
});
