# Desempenho e carga

Cumpre a linha "Desempenho" da estratégia de testes (spec §15.1): dashboards, pesquisas, relatórios, jobs, concorrência e limites de carga.

## Como correr

```bash
pnpm --filter @nexora/api perf                     # escala 1 (≈ 1 min de geração de dados + medição)
PERF_SCALE=0.2 pnpm --filter @nexora/api perf      # como na CI
```

| Variável | Por omissão | Para que serve |
|---|---|---|
| `PERF_DATABASE_URL` | `DATABASE_URL` com a base `nexora_perf` | Base própria, **apagada e recriada** a cada execução (o nome tem de conter `perf`). |
| `PERF_SCALE` | `1` | Volume de dados (ver tabela abaixo). |
| `PERF_CONCURRENCY` | `10` | Pedidos simultâneos por cenário (o dobro na carga mista). |
| `PERF_REQUESTS` | `100` | Pedidos por cenário (quatro vezes mais na carga mista). |
| `PERF_OUT` | pasta atual | Onde escrever `perf-report.json` e `perf-report.md`. |

O script (`apps/api/src/ops/perf.ts`):

1. recria a base, aplica as migrations (com RLS) e os dados de plataforma;
2. arranca a API completa dentro do processo, numa porta livre, com o limite de pedidos levantado (`RATE_LIMIT_MAX`);
3. regista a empresa medida e 4 empresas "vizinhas" pela API, com 3 unidades cada, e gera dados fictícios diretamente na base. As vizinhas têm metade do volume, para que os filtros por empresa e o RLS pesem como em produção. A auditoria gerada tem a cadeia de hash válida;
4. mede cada cenário com pedidos simultâneos, por HTTP real e sessão de administrador, e calcula p50, p95, máximo e pedidos por segundo;
5. falha (código de saída 1) se algum p95 ultrapassar o orçamento ou se houver respostas de erro.

Volumes da empresa medida na escala 1: 5 000 produtos, 10 000 clientes, 50 000 vendas (25 % a prazo, 1 a 4 linhas, 12 meses), cerca de 10 000 recebimentos, cerca de 125 000 movimentos de stock, 20 000 movimentos financeiros e 50 000 registos de auditoria.

## Orçamentos (p95)

| Tipo | Orçamento |
|---|---|
| Sessão (`/api/auth/me`) | 150 ms |
| Pesquisa global, listagens e filtros | 400 ms (500 ms com paginação funda ou ordenação) |
| Dashboard | 800 ms |
| Escrita (nova venda, com stock, numeração e auditoria) | 800 ms |
| Relatórios (a receber, previsão de tesouraria) | 1 500 ms |
| Relatórios pesados (risco por cliente, previsão de rutura) | 2 000 ms |
| Carga mista (leitura e escrita, 20 simultâneos) | 1 000 ms |

São metas iniciais para PME e devem ser revistas com dados reais de produção.

## Resultados (escala 1, 4 vCPU, PostgreSQL 16 na mesma máquina)

A primeira medição encontrou 5 cenários fora do orçamento. Foram corrigidos assim:

| Cenário | p95 antes | p95 depois | Causa e correção |
|---|---:|---:|---|
| Dashboard | 923 ms | 286 ms | Carregava todas as vendas a prazo, incluindo as pagas, só para somar dois totais. Agora `receivablesTotals` calcula-os em SQL, com a mesma regra de vencido (teste de equivalência em `receivables-totals.test.ts`). |
| Extrato de cliente | 1 067 ms | 52 ms | Calculava o risco de todos os clientes para mostrar um. Agora `customerRisk` filtra pelo cliente. Novo índice `sales_orders (tenant_id, customer_id)`. |
| Movimentos de stock | 897 ms | 278 ms | Não havia índice: cada página lia e ordenava todos os movimentos. Novos índices `(tenant_id, created_at)` e `(tenant_id, product_id, created_at)`. |
| Vendas ordenadas por total | 510 ms | 144 ms | Novo índice `sales_orders (tenant_id, total)`. |
| Carga mista | 1 019 ms | 395 ms | Efeito das correções anteriores. |
| Relatório "a receber" | 977 ms | 553 ms | Passa a ler só as vendas por pagar. |

Também foi corrigido um problema que crescia com a plataforma. Em cada escrita, `audit()` procura o último registo da cadeia da empresa. Com `order by id desc limit 1`, o PostgreSQL percorria a chave primária para trás através dos registos de **todas** as empresas, sob o bloqueio da cadeia: 75 000 linhas e 13 a 22 ms para uma empresa sem atividade recente, cada vez pior com o crescimento. Agora a consulta usa `max(id)` com o novo índice `audit_events (tenant_id, id)` e demora 0,3 ms.

Resultado completo da última execução: todos os 19 cenários dentro do orçamento e sem erros. O relatório é gerado em `perf-report.md`, e na CI fica disponível como artefacto `perf-report`.

## Limites observados

- **Escrita na mesma empresa**: cerca de 35 a 40 vendas por segundo com 10 pedidos simultâneos. As vendas de uma empresa são serializadas de propósito (numeração sem falhas, stock e cadeia de auditoria). Chega para PME; se uma empresa precisar de mais, a numeração e a auditoria podem passar a ser atribuídas por lote.
- **Relatórios de risco e previsão**: são calculados no momento sobre o histórico completo (cerca de 1 s com 12 500 vendas a prazo). Com volumes muito maiores convém guardar o resultado em cache ou calculá-lo num job.
- **Contagens das listagens**: `count(*)` por empresa lê todas as linhas da empresa. Com centenas de milhares de registos por empresa, a paginação deve passar a usar cursor ou contagem estimada.
- A medição corre num único processo Node. Em produção a API escala horizontalmente (ADR-0004), mas o PostgreSQL e o pool (`DB_POOL_MAX`) são o limite partilhado.
- Os Core Web Vitals da interface não estão incluídos e ficam para quando houver site em produção e um coletor escolhido.
