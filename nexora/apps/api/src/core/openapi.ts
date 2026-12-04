/**
 * Documentação OpenAPI 3 gerada a partir do código (spec §12.4): os parâmetros e corpos vêm dos mesmos
 * esquemas Zod usados na validação (`routeSchemas` de cada módulo) e os resumos, permissões e tipo de acesso
 * de `openapi-catalog.ts`. A documentação não altera a validação: é aplicada só pelo `transform` do
 * @fastify/swagger. Servida em `/api/docs` (interativa) e `/api/docs/json`.
 */
import { z } from "zod";
import { ROUTE_CATALOG, tagFor, type Access } from "./openapi-catalog.js";

type Loc = "body" | "query" | "params";
/** Esquemas Zod de entrada de cada rota ("MÉTODO /caminho"), os mesmos usados na validação. */
export type RouteSchemas = Record<string, Partial<Record<Loc, z.ZodTypeAny | z.ZodTypeAny[]>>>;

type Json = Record<string, any>;

/** Converte um esquema Zod no JSON Schema da entrada aceite (antes de transformações/valores por omissão). */
export function toJsonSchema(schema: z.ZodTypeAny): Json {
  const js = z.toJSONSchema(schema, { io: "input", unrepresentable: "any", target: "openapi-3.0" }) as Json;
  delete js.$schema;
  return js;
}

/** Junta as propriedades de vários esquemas de objeto (rotas que validam a query em mais de um passo). */
function objectSchema(schemas: z.ZodTypeAny | z.ZodTypeAny[] | undefined): Json | null {
  if (!schemas) return null;
  const list = (Array.isArray(schemas) ? schemas : [schemas]).map(toJsonSchema);
  const out: Json = { type: "object", properties: {}, required: [] as string[] };
  for (const s of list) {
    Object.assign(out.properties, s.properties ?? {});
    out.required.push(...(s.required ?? []));
  }
  return out;
}

const ACCESS_TEXT: Record<Access, string> = {
  session: "Sessão de utilizador numa empresa (cookie nx_session).",
  account: "Sessão de utilizador (pode não ter empresa ativa nem 2FA concluído).",
  public: "Público, sem sessão.",
  platform: "Portal Nexora (cookie nx_admin, administrador da plataforma).",
  signed: "Pedido assinado pelo fornecedor (HMAC).",
  internal: "Interno.",
};

/** Esquema partilhado dos erros (registado com app.addSchema; aparece uma vez em components.schemas). */
export const API_ERROR_SCHEMA = {
  $id: "ApiError",
  title: "ApiError",
  type: "object",
  required: ["error"],
  properties: { error: { type: "object", required: ["code", "message"], properties: { code: { type: "string" }, message: { type: "string" }, details: { type: "object", additionalProperties: true } } } },
};
const err = (description: string) => ({ description, $ref: "ApiError#" });
const ERROR_RESPONSES = {
  400: err("Dados inválidos (details.fields indica o campo)."),
  401: err("Sem sessão válida (UNAUTHENTICATED, MFA_REQUIRED)."),
  403: err("Sem permissão, módulo não contratado ou subscrição limitada (FORBIDDEN, MODULE_NOT_CONTRACTED, SUBSCRIPTION_READ_ONLY, SUBSCRIPTION_SUSPENDED, SEGREGATION_OF_DUTIES)."),
  404: err("Não encontrado (também para recursos de outra empresa)."),
  429: err("Demasiados pedidos (RATE_LIMITED)."),
};

export const OPENAPI_BASE = {
  openapi: {
    openapi: "3.0.3",
    info: {
      title: "Nexora API",
      version: "1.0.0",
      description: [
        "API v1 da plataforma Nexora (multi-tenant). Cada pedido é validado no servidor quanto a sessão, empresa, permissão, estado da subscrição e módulo contratado.",
        "",
        "- Pedidos de escrita exigem o cabeçalho `x-nexora-csrf: 1`.",
        "- Erros: `{ \"error\": { \"code\", \"message\", \"details?\" } }`; um recurso de outra empresa responde 404, como um inexistente.",
        "- Listagens: `page`, `pageSize` (≤ 100), `q`, `sort`, `dir` → `{ items, total }`.",
        "- Cada resposta inclui `x-request-id` e `x-trace-id` para correlação com os registos.",
      ].join("\n"),
    },
    servers: [{ url: "/", description: "Mesma origem da aplicação" }],
    tags: [] as { name: string }[],
    components: {
      securitySchemes: {
        session: { type: "apiKey", in: "cookie", name: "nx_session", description: "Sessão de utilizador (httpOnly)." },
        platformSession: { type: "apiKey", in: "cookie", name: "nx_admin", description: "Sessão do portal Nexora." },
        csrf: { type: "apiKey", in: "header", name: "x-nexora-csrf", description: "Obrigatório (valor 1) em pedidos de escrita." },
        webhookSignature: { type: "apiKey", in: "header", name: "x-nexora-signature", description: "HMAC-SHA256 do corpo com o segredo do webhook." },
      },
    },
  },
};

/** Caminho do Fastify (":id") para o formato OpenAPI ("{id}") e chave do catálogo. */
const routeKey = (method: string, url: string) => `${method.toUpperCase()} ${url}`;

/** "POST /api/sales/orders/:id/payments" → "postSalesOrdersIdPayments". */
export const operationId = (method: string, url: string) =>
  method.toLowerCase() + url.replace(/^\/api/, "").split(/[^A-Za-z0-9]+/).filter(Boolean).map((p) => p[0].toUpperCase() + p.slice(1)).join("");

/** `transform` do @fastify/swagger: acrescenta resumo, grupo, permissões, parâmetros, corpo e erros. */
export function openapiTransform(schemas: RouteSchemas) {
  return ({ schema, url, route }: { schema: Json; url: string; route: { method: string | string[] } }) => {
    const method = Array.isArray(route.method) ? route.method[0] : route.method;
    const key = routeKey(method, url);
    const entry = ROUTE_CATALOG[key];
    if (method === "HEAD" || !entry || entry.access === "internal") return { schema: { ...schema, hide: true }, url };
    const s = schemas[key] ?? {};
    const isWrite = !["GET", "HEAD", "OPTIONS"].includes(method);
    const permissions = entry.permissions ?? [];
    const description = [
      ACCESS_TEXT[entry.access ?? "session"],
      permissions.length ? `Permissões: ${permissions.map((p) => `\`${p}\``).join(", ")}.` : "",
      entry.description ?? "",
    ].filter(Boolean).join("\n\n");
    const security =
      entry.access === "public" ? [] :
      entry.access === "signed" ? [{ webhookSignature: [] }] :
      entry.access === "platform" ? [isWrite ? { platformSession: [], csrf: [] } : { platformSession: [] }] :
      [isWrite ? { session: [], csrf: [] } : { session: [] }];
    const out: Json = {
      ...schema,
      summary: entry.summary,
      description,
      tags: [tagFor(url)],
      operationId: operationId(method, url),
      security,
      ...(permissions.length ? { "x-permissions": permissions } : {}),
    };
    const params = objectSchema(s.params);
    const query = objectSchema(s.query);
    if (params) out.params = params;
    if (query) out.querystring = query;
    if (s.body) out.body = toJsonSchema(Array.isArray(s.body) ? s.body[0] : s.body);
    const response: Json = { 200: { description: "Sucesso", type: "object", additionalProperties: true }, ...ERROR_RESPONSES };
    if (entry.access === "public") delete response[401];
    out.response = response;
    return { schema: out, url };
  };
}
