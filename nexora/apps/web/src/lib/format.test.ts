// Executar com: pnpm --filter @nexora/web test  (node --test, sem dependências)
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatCompact, formatDate, formatDateTime, formatMoney, formatNumber, formatTime, resolvePrefs } from "./format.ts";

const NB = " ";

test("números respeitam o estilo de separadores", () => {
  assert.equal(formatNumber(1234567.891, "space_comma"), `1${NB}234${NB}567,89`);
  assert.equal(formatNumber(1234567.891, "dot_comma"), "1.234.567,89");
  assert.equal(formatNumber(1234567.891, "comma_dot"), "1,234,567.89");
  assert.equal(formatNumber(12.5, "comma_dot"), "12.5");
  assert.equal(formatNumber(12.5, "comma_dot", 2, true), "12.50");
  assert.equal(formatNumber(-1500, "dot_comma"), "-1.500");
  assert.equal(formatNumber(-0.001, "dot_comma"), "0");
  assert.equal(formatNumber(999, "space_comma"), "999");
});

test("moeda: símbolo da moeda da empresa e posição conforme o estilo", () => {
  assert.equal(formatMoney(250000, { numberStyle: "space_comma" }, "AOA"), `250${NB}000${NB}Kz`);
  assert.equal(formatMoney(250000, { numberStyle: "comma_dot" }, "USD"), `US$${NB}250,000`);
  assert.equal(formatMoney(-1999.6, { numberStyle: "dot_comma" }, "EUR"), `-2.000${NB}€`);
  assert.equal(formatMoney(10, { numberStyle: "dot_comma" }, "XYZ"), `10${NB}XYZ`);
});

test("datas sem hora não mudam de dia com o fuso horário", () => {
  assert.equal(formatDate("2026-01-05", "dmy"), "05/01/2026");
  assert.equal(formatDate("2026-01-05", "ymd"), "2026-01-05");
  assert.equal(formatDate("2026-01-05", "mdy"), "01/05/2026");
  assert.equal(formatDate("não é data", "dmy"), "—");
});

test("hora em 24h ou 12h", () => {
  const d = new Date(2026, 10, 30, 0, 7);
  assert.equal(formatTime(d, "24h"), "00:07");
  assert.equal(formatTime(d, "12h"), "12:07 AM");
  assert.equal(formatTime(new Date(2026, 10, 30, 13, 45), "12h"), "1:45 PM");
  assert.equal(formatDateTime(new Date(2026, 10, 30, 13, 45), { dateOrder: "ymd", clock: "24h" }), "2026-11-30 13:45");
});

test("preferências: escolhas do utilizador sobrepõem-se ao idioma", () => {
  assert.deepEqual(resolvePrefs("pt", {}), { dateOrder: "dmy", numberStyle: "space_comma", clock: "24h", currency: "AOA" });
  assert.equal(resolvePrefs("en", null, "USD").numberStyle, "comma_dot");
  assert.equal(resolvePrefs("en", { numberStyle: "dot_comma", clock: "12h" }, "EUR").numberStyle, "dot_comma");
});

test("notação compacta", () => {
  assert.equal(formatCompact(1_250_000, "space_comma", "pt"), "1,3 M");
  assert.equal(formatCompact(1_250_000, "comma_dot", "en"), "1.3M");
  assert.equal(formatCompact(850, "comma_dot", "en"), "850");
  assert.equal(formatCompact(4000, "space_comma", "pt"), "4 mil");
});
