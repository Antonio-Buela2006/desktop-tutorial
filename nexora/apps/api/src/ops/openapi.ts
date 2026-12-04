/**
 * Exporta a especificação OpenAPI para `docs/api/openapi.json` (para clientes e ferramentas externas).
 *   pnpm --filter @nexora/api openapi           # escreve o ficheiro
 *   pnpm --filter @nexora/api openapi --check   # falha se o ficheiro não estiver em dia (CI)
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? "warn";
const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../docs/api/openapi.json");

async function main() {
  const { buildApp } = await import("../app.js");
  const { sql } = await import("../db/client.js");
  const app = await buildApp();
  await app.ready();
  const json = JSON.stringify(app.swagger(), null, 2) + "\n";
  await app.close();
  await sql.end();
  if (process.argv.includes("--check")) {
    let current = "";
    try { current = readFileSync(out, "utf8"); } catch { /* inexistente */ }
    if (current !== json) {
      console.error("docs/api/openapi.json está desatualizado: corra `pnpm --filter @nexora/api openapi`.");
      process.exitCode = 1;
    } else console.log("docs/api/openapi.json em dia.");
    return;
  }
  writeFileSync(out, json);
  console.log(`Escrito ${path.relative(process.cwd(), out)}`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
