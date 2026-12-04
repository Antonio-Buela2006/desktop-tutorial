/**
 * Teste de desempenho e carga (spec §15.1 "Desempenho": dashboards, pesquisas, relatórios, concorrência e carga).
 *
 *   pnpm perf                       # escala 1 (≈ 50 000 vendas na empresa medida)
 *   PERF_SCALE=0.2 pnpm perf        # mais rápido (usado na CI)
 *
 * Usa uma base própria (PERF_DATABASE_URL, por omissão nexora_perf), que é recriada a cada execução:
 * não toca na base de desenvolvimento nem na de testes. Arranca a API dentro do processo, numa porta livre,
 * cria a empresa medida e outras empresas "vizinhas" (para que os filtros por empresa e o RLS pesem como em
 * produção), mede cada endpoint com pedidos simultâneos e falha se algum p95 ultrapassar o orçamento ou se
 * houver respostas de erro. Escreve o relatório em `perf-report.json` e `perf-report.md` (pasta PERF_OUT).
 */
import postgres from "postgres";
import { randomUUID } from "node:crypto";
import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const SCALE = Number(process.env.PERF_SCALE ?? 1);
const CONCURRENCY = Number(process.env.PERF_CONCURRENCY ?? 10);
const REQUESTS = Number(process.env.PERF_REQUESTS ?? 100);
const OUT = process.env.PERF_OUT ?? process.cwd();
const PERF_URL = process.env.PERF_DATABASE_URL ?? (process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/nexora").replace(/\/[^/?]+(\?|$)/, "/nexora_perf$1");

// A API tem de ler estas variáveis antes de carregar a configuração. Em modo "test" a configuração usaria
// a base de testes e desligaria os registos, por isso a medição corre sempre como desenvolvimento.
if (process.env.NODE_ENV === "test") process.env.NODE_ENV = "development";
delete process.env.VITEST;
process.env.DATABASE_URL = PERF_URL;
process.env.RATE_LIMIT_MAX = "1000000";
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? "warn";
process.env.MAIL_TRANSPORT = "console";

/* ------------------------------ base de dados ------------------------------ */

async function recreateDatabase() {
  const u = new URL(PERF_URL);
  const name = u.pathname.slice(1);
  if (!/^[a-z0-9_]+$/.test(name) || !name.includes("perf")) throw new Error(`Base de desempenho inválida: ${name} (o nome tem de conter "perf")`);
  u.pathname = "/postgres";
  const admin = postgres(u.toString(), { onnotice: () => {} });
  await admin.unsafe(`drop database if exists ${name} with (force)`);
  await admin.unsafe(`create database ${name}`);
  await admin.end();
}

/* ------------------------------ geração de dados ------------------------------ */

const rnd = (n: number) => Math.floor(Math.random() * n);
const pick = <T>(a: T[]) => a[rnd(a.length)];
const FIRST = ["Ana", "João", "Maria", "Pedro", "Luísa", "Carlos", "Teresa", "Manuel", "Rosa", "António", "Helena", "Paulo"];
const LAST = ["Silva", "Santos", "Neto", "Domingos", "Fernandes", "Cardoso", "Lopes", "Mendes", "Sebastião", "Costa"];
const ITEMS = ["Arroz", "Feijão", "Óleo", "Açúcar", "Farinha", "Sabão", "Leite", "Massa", "Sal", "Café", "Água", "Sumo"];
const dayStr = (d: Date) => d.toISOString().slice(0, 10);

async function insertChunks(sql: postgres.Sql, table: string, rows: Record<string, unknown>[], size = 2000) {
  for (let i = 0; i < rows.length; i += size) await sql`insert into ${sql(table)} ${sql(rows.slice(i, i + size) as any)}`;
}

/** Dados fictícios de uma empresa, com volumes proporcionais a `scale`. Auditoria com cadeia de hash válida. */
async function generate(sql: postgres.Sql, tenantId: string, membershipId: string, branchIds: string[], scale: number) {
  const { sha256 } = await import("../core/crypto.js");
  const { canonicalJson } = await import("../core/audit.js");
  const n = (x: number) => Math.max(10, Math.round(x * scale));
  const now = Date.now();
  const DAY = 86_400_000;

  const products = Array.from({ length: n(5000) }, (_, i) => {
    const price = 500 + rnd(50_000);
    return { id: randomUUID(), tenant_id: tenantId, sku: `P-${String(i).padStart(6, "0")}`, name: `${pick(ITEMS)} ${pick(["1kg", "5kg", "25kg", "1L", "5L", "pack 6"])} ${i}`, unit_price: price, unit_cost: Math.round(price * 0.7), stock_qty: rnd(500), reorder_level: rnd(30) };
  });
  for (const p of products.slice(0, 50)) p.stock_qty = 1_000_000; // usados na escrita concorrente
  await insertChunks(sql, "products", products);

  const customers = Array.from({ length: n(10_000) }, (_, i) => ({ id: randomUUID(), tenant_id: tenantId, name: `${pick(FIRST)} ${pick(LAST)} ${i}`, email: `cliente${i}@exemplo.invalid`, phone: `9${String(rnd(1e8)).padStart(8, "0")}` }));
  await insertChunks(sql, "customers", customers);

  const sales: Record<string, unknown>[] = [];
  const payments: Record<string, unknown>[] = [];
  const moves: Record<string, unknown>[] = [];
  const nSales = n(50_000);
  for (let i = 0; i < nSales; i++) {
    const soldAt = new Date(now - rnd(365) * DAY - rnd(DAY));
    const lines = Array.from({ length: 1 + rnd(4) }, () => {
      const p = pick(products);
      const q = 1 + rnd(5);
      return { productId: p.id, name: p.name, quantity: q, unitPrice: p.unit_price, total: q * p.unit_price };
    });
    const total = lines.reduce((s, l) => s + l.total, 0);
    const credit = Math.random() < 0.25;
    const customer = credit || Math.random() < 0.6 ? pick(customers).id : null;
    const due = credit ? new Date(soldAt.getTime() + (15 + rnd(45)) * DAY) : null;
    const paid = credit ? (Math.random() < 0.6 ? total : Math.random() < 0.5 ? Math.round(total / 2) : 0) : total;
    const id = randomUUID();
    const branchId = branchIds.length && Math.random() < 0.7 ? pick(branchIds) : null;
    sales.push({ id, tenant_id: tenantId, number: `V-${String(i + 1).padStart(6, "0")}`, customer_id: credit ? customer ?? pick(customers).id : customer, branch_id: branchId, lines: sql.json(lines as any), total, status: Math.random() < 0.02 ? "canceled" : "confirmed", sold_at: soldAt, due_date: due ? dayStr(due) : null, amount_paid: paid, paid_at: paid >= total ? soldAt : null, created_by: membershipId });
    if (credit && paid > 0) payments.push({ id: randomUUID(), tenant_id: tenantId, sale_id: id, amount: paid, paid_on: dayStr(new Date(Math.min(now, soldAt.getTime() + rnd(40) * DAY))), created_by: membershipId });
    for (const l of lines) moves.push({ id: randomUUID(), tenant_id: tenantId, product_id: l.productId, branch_id: branchId, delta: -l.quantity, reason: "Venda", ref_type: "sale", ref_id: id, created_by: membershipId, created_at: soldAt });
  }
  await insertChunks(sql, "sales_orders", sales, 1000);
  await insertChunks(sql, "sale_payments", payments);
  await insertChunks(sql, "stock_movements", moves);
  await sql`select setval(pg_get_serial_sequence('audit_events','id'), (select coalesce(max(id),1) from audit_events))`;

  const finance = Array.from({ length: n(20_000) }, () => {
    const income = Math.random() < 0.45;
    return { id: randomUUID(), tenant_id: tenantId, kind: income ? "income" : "expense", category: income ? pick(["Vendas", "Serviços", "Outros"]) : pick(["Salários", "Renda", "Energia", "Transporte", "Fornecedores"]), description: "Movimento fictício", amount: 1000 + rnd(500_000), occurred_on: dayStr(new Date(now - rnd(365) * DAY)), branch_id: branchIds.length && Math.random() < 0.5 ? pick(branchIds) : null, status: Math.random() < 0.03 ? "pending_approval" : "approved", created_by: membershipId };
  });
  await insertChunks(sql, "finance_transactions", finance);

  // Auditoria encadeada a seguir aos registos já existentes da empresa (criados no registo).
  const [last] = await sql`select hash from audit_events where tenant_id = ${tenantId} order by id desc limit 1`;
  let prev: string | null = last?.hash ?? null;
  const audits: Record<string, unknown>[] = [];
  const nAudit = n(50_000);
  for (let i = 0; i < nAudit; i++) {
    const createdAt = new Date(now - (nAudit - i) * 30_000);
    const body = { tenantId, actorType: "user", actorId: membershipId, action: pick(["sale.created", "customer.created", "finance.created", "inventory.adjusted", "auth.login"]), entityType: "sale", entityId: randomUUID(), summary: "Registo fictício de desempenho.", metadata: {}, createdAt: createdAt.toISOString() };
    const hash = sha256((prev ?? "") + canonicalJson(body));
    audits.push({ tenant_id: tenantId, actor_type: body.actorType, actor_id: body.actorId, action: body.action, entity_type: body.entityType, entity_id: body.entityId, summary: body.summary, metadata: sql.json({}), created_at: createdAt, prev_hash: prev, hash });
    prev = hash;
  }
  await insertChunks(sql, "audit_events", audits);

  return { products: products.length, customers: customers.length, sales: sales.length, payments: payments.length, stockMovements: moves.length, finance: finance.length, audit: audits.length, sampleCustomerId: pick(customers.filter((c) => sales.some((s) => s.customer_id === c.id))).id, sampleProductIds: products.slice(0, 50).map((p) => p.id) };
}

/* ------------------------------ cliente HTTP ------------------------------ */

class Http {
  cookie = "";
  constructor(private base: string) {}
  async req(method: string, url: string, body?: unknown) {
    const res = await fetch(this.base + url, { method, headers: { "x-nexora-csrf": "1", ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(this.cookie ? { cookie: this.cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of res.headers.getSetCookie()) {
      const pair = c.split(";")[0];
      const name = pair.split("=")[0];
      this.cookie = [...this.cookie.split("; ").filter((x) => x && !x.startsWith(name + "=")), pair].join("; ");
    }
    const text = await res.text();
    let json: any = text;
    try { json = JSON.parse(text); } catch { /* corpo não JSON (PDF) */ }
    return { status: res.status, body: json, bytes: text.length };
  }
}

async function signup(base: string, sql: postgres.Sql, label: string) {
  const c = new Http(base);
  const email = `${label}-${Date.now().toString(36)}@perf.invalid`;
  const r = await c.req("POST", "/api/auth/signup", { company: { name: `Empresa ${label} (fictícia)` }, admin: { name: "Admin Desempenho", email, password: "SenhaForte123" }, planCode: "enterprise", modules: ["crm", "inventory", "sales", "finance"], mode: "trial", acceptTerms: true });
  if (r.status !== 200) throw new Error(`registo falhou: ${JSON.stringify(r.body)}`);
  const tenantId = r.body.tenantId as string;
  await sql`update tenants set settings = jsonb_set(settings, '{require2fa}', '"off"') where id = ${tenantId}`;
  const me = await c.req("GET", "/api/auth/me");
  const branchIds: string[] = [];
  for (const [code, name] of [["LDA", "Luanda"], ["BGL", "Benguela"], ["HUA", "Huambo"]]) {
    const b = await c.req("POST", "/api/company/branches", { code, name });
    if (b.status !== 200) throw new Error(`unidade: ${JSON.stringify(b.body)}`);
    branchIds.push(b.body.id);
  }
  return { client: c, tenantId, membershipId: me.body.membership.id as string, branchIds };
}

/* ------------------------------ medição ------------------------------ */

type Scenario = { name: string; budgetMs: number; run: (i: number) => Promise<{ status: number }> };
type Result = { name: string; requests: number; errors: number; p50: number; p95: number; max: number; rps: number; budgetMs: number; ok: boolean };

const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];

async function measure(s: Scenario, requests = REQUESTS, concurrency = CONCURRENCY): Promise<Result> {
  const times: number[] = [];
  let errors = 0;
  let next = 0;
  const firstErrors: string[] = [];
  const t0 = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < requests) {
      const i = next++;
      const a = performance.now();
      const r = await s.run(i);
      times.push(performance.now() - a);
      if (r.status >= 400) { errors++; if (firstErrors.length < 3) firstErrors.push(`${r.status} ${JSON.stringify((r as any).body).slice(0, 200)}`); }
    }
  }));
  const elapsed = (performance.now() - t0) / 1000;
  times.sort((a, b) => a - b);
  const res = { name: s.name, requests, errors, p50: Math.round(pct(times, 50)), p95: Math.round(pct(times, 95)), max: Math.round(times[times.length - 1]), rps: Math.round(requests / elapsed), budgetMs: s.budgetMs, ok: false };
  res.ok = errors === 0 && res.p95 <= s.budgetMs;
  console.log(`${res.ok ? "✓" : "✗"} ${s.name.padEnd(44)} p50 ${String(res.p50).padStart(5)} ms · p95 ${String(res.p95).padStart(5)} ms (orçamento ${s.budgetMs}) · máx ${res.max} · ${res.rps} pedidos/s${errors ? ` · ${errors} erros: ${firstErrors.join(" | ")}` : ""}`);
  return res;
}

/* ------------------------------ execução ------------------------------ */

async function main() {
  console.log(`Base: ${PERF_URL.replace(/\/\/[^@]*@/, "//***@")} · escala ${SCALE} · ${CONCURRENCY} pedidos simultâneos · ${REQUESTS} pedidos por cenário`);
  await recreateDatabase();
  const { runMigrations } = await import("../db/migrate.js");
  const { seedPlatform } = await import("../db/seed.js");
  await runMigrations();
  await seedPlatform();
  const { buildApp } = await import("../app.js");
  const app = await buildApp();
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  const base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  const sql = postgres(PERF_URL, { onnotice: () => {}, max: 4 });

  try {
    const tg = performance.now();
    const main = await signup(base, sql, "medida");
    const volumes = await generate(sql, main.tenantId, main.membershipId, main.branchIds, SCALE);
    for (let i = 0; i < 4; i++) {
      const v = await signup(base, sql, `vizinha${i}`);
      await generate(sql, v.tenantId, v.membershipId, v.branchIds, SCALE * 0.5);
    }
    await sql`analyze`;
    console.log(`Dados gerados em ${Math.round((performance.now() - tg) / 1000)} s:`, JSON.stringify({ ...volumes, sampleCustomerId: undefined, sampleProductIds: undefined }));

    const c = main.client;
    const get = (u: string) => () => c.req("GET", u);
    const terms = ["Silva", "Arroz", "Maria 12", "P-0001", "xyz-nada"];
    const scenarios: Scenario[] = [
      { name: "GET /api/auth/me (sessão)", budgetMs: 150, run: get("/api/auth/me") },
      { name: "GET /api/dashboard", budgetMs: 800, run: get("/api/dashboard") },
      { name: "GET /api/dashboard?branchId (unidade)", budgetMs: 800, run: get(`/api/dashboard?branchId=${main.branchIds[0]}`) },
      { name: "GET /api/search (pesquisa global)", budgetMs: 400, run: (i) => c.req("GET", `/api/search?q=${encodeURIComponent(terms[i % terms.length])}`) },
      { name: "GET /api/sales/orders (1.ª página)", budgetMs: 400, run: get("/api/sales/orders?page=1&pageSize=20") },
      { name: "GET /api/sales/orders (página 200)", budgetMs: 500, run: get("/api/sales/orders?page=200&pageSize=20") },
      { name: "GET /api/sales/orders (ordenar por total)", budgetMs: 500, run: get("/api/sales/orders?page=1&pageSize=20&sort=total&dir=desc") },
      { name: "GET /api/crm/customers?q=", budgetMs: 400, run: (i) => c.req("GET", `/api/crm/customers?q=${encodeURIComponent(terms[i % terms.length])}`) },
      { name: "GET /api/inventory/products?q=", budgetMs: 400, run: (i) => c.req("GET", `/api/inventory/products?q=${encodeURIComponent(terms[i % terms.length])}`) },
      { name: "GET /api/inventory/movements", budgetMs: 400, run: get("/api/inventory/movements") },
      { name: "GET /api/finance/transactions?q=", budgetMs: 400, run: get("/api/finance/transactions?q=Renda") },
      { name: "GET /api/audit (1.ª página)", budgetMs: 400, run: get("/api/audit") },
      { name: "GET /api/sales/receivables (relatório)", budgetMs: 1500, run: get("/api/sales/receivables") },
      { name: "GET /api/sales/customer-risk (relatório)", budgetMs: 2000, run: get("/api/sales/customer-risk") },
      { name: "GET /api/crm/customers/:id/statement", budgetMs: 500, run: get(`/api/crm/customers/${volumes.sampleCustomerId}/statement`) },
      { name: "GET /api/inventory/stock-forecast", budgetMs: 2000, run: get("/api/inventory/stock-forecast") },
      { name: "GET /api/finance/cashflow-forecast", budgetMs: 1500, run: get("/api/finance/cashflow-forecast") },
      { name: "POST /api/sales/orders (escrita concorrente)", budgetMs: 800, run: (i) => c.req("POST", "/api/sales/orders", { branchId: null, lines: [{ productId: volumes.sampleProductIds[i % volumes.sampleProductIds.length], quantity: 1 }] }) },
    ];
    // Aquecimento (planos de consulta, caches de ligação).
    for (const s of scenarios.slice(0, 3)) await measure({ ...s, name: s.name + " (aquecimento)" }, 10, 2).catch(() => {});
    console.log("");
    const results: Result[] = [];
    for (const s of scenarios) results.push(await measure(s));
    // Carga mista: vários utilizadores a navegar ao mesmo tempo, leitura e escrita.
    const mixed = scenarios.filter((s) => !s.name.includes("relatório") && !s.name.includes("forecast"));
    results.push(await measure({ name: "Carga mista (leitura + escrita)", budgetMs: 1000, run: (i) => mixed[i % mixed.length].run(i) }, REQUESTS * 4, CONCURRENCY * 2));

    const failed = results.filter((r) => !r.ok);
    mkdirSync(OUT, { recursive: true });
    const meta = { date: new Date().toISOString(), scale: SCALE, concurrency: CONCURRENCY, requestsPerScenario: REQUESTS, volumes: { ...volumes, sampleCustomerId: undefined, sampleProductIds: undefined }, neighbours: 4 };
    writeFileSync(path.join(OUT, "perf-report.json"), JSON.stringify({ ...meta, results }, null, 2));
    writeFileSync(path.join(OUT, "perf-report.md"), [
      `# Relatório de desempenho`, "", `${meta.date} · escala ${SCALE} · ${CONCURRENCY} pedidos simultâneos · ${REQUESTS} pedidos por cenário · 4 empresas vizinhas a metade da escala`, "",
      `Volumes da empresa medida: ${Object.entries(meta.volumes).filter(([, v]) => v !== undefined).map(([k, v]) => `${k} ${v}`).join(" · ")}`, "",
      "| Cenário | p50 (ms) | p95 (ms) | Orçamento p95 | Máx. | Pedidos/s | Erros | |", "|---|---:|---:|---:|---:|---:|---:|---|",
      ...results.map((r) => `| ${r.name} | ${r.p50} | ${r.p95} | ${r.budgetMs} | ${r.max} | ${r.rps} | ${r.errors} | ${r.ok ? "✓" : "✗"} |`), "",
    ].join("\n"));
    console.log(`\nRelatório: ${path.join(OUT, "perf-report.md")}`);
    if (failed.length) { console.error(`${failed.length} cenário(s) fora do orçamento ou com erros.`); process.exitCode = 1; }
  } finally {
    await sql.end();
    await app.close();
    const { sql: client } = await import("../db/client.js");
    await client.end();
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
