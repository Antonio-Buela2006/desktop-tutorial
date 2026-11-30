/**
 * Formatação de datas, números e moeda conforme as preferências do utilizador (§11).
 * Funções puras e determinísticas (não dependem do ICU do navegador), testadas em `format.test.ts`.
 */
export type DateOrder = "dmy" | "ymd" | "mdy";
export type NumberStyle = "space_comma" | "dot_comma" | "comma_dot";
export type Clock = "24h" | "12h";
export type FormatPrefs = { dateOrder: DateOrder; numberStyle: NumberStyle; clock: Clock; currency: string };
export type UserFormats = Partial<Omit<FormatPrefs, "currency">>;

/** Valores por omissão de cada idioma, quando o utilizador não escolheu. */
export function defaultsFor(lang: string): Omit<FormatPrefs, "currency"> {
  return lang === "en" ? { dateOrder: "dmy", numberStyle: "comma_dot", clock: "24h" } : { dateOrder: "dmy", numberStyle: "space_comma", clock: "24h" };
}

export function resolvePrefs(lang: string, formats: UserFormats | null | undefined, currency = "AOA"): FormatPrefs {
  const d = defaultsFor(lang);
  const f = formats ?? {};
  return { dateOrder: f.dateOrder ?? d.dateOrder, numberStyle: f.numberStyle ?? d.numberStyle, clock: f.clock ?? d.clock, currency: currency || "AOA" };
}

const SEP: Record<NumberStyle, { group: string; decimal: string }> = {
  space_comma: { group: " ", decimal: "," },
  dot_comma: { group: ".", decimal: "," },
  comma_dot: { group: ",", decimal: "." },
};

const SYMBOL: Record<string, string> = { AOA: "Kz", EUR: "€", USD: "US$", BRL: "R$", GBP: "£", ZAR: "R", MZN: "MT", CVE: "Esc" };

/** Número com separadores do estilo; `maxDecimals` casas no máximo (zeros finais removidos salvo `fixed`). */
export function formatNumber(n: number, style: NumberStyle, maxDecimals = 2, fixed = false): string {
  if (!Number.isFinite(n)) return "—";
  const { group, decimal } = SEP[style];
  const neg = n < 0;
  let [int, frac = ""] = Math.abs(n).toFixed(maxDecimals).split(".");
  if (!fixed) frac = frac.replace(/0+$/, "");
  int = int.replace(/\B(?=(\d{3})+(?!\d))/g, group);
  const out = frac ? `${int}${decimal}${frac}` : int;
  return neg && /[1-9]/.test(out) ? `-${out}` : out;
}

/** Valor monetário sem casas decimais (como nas listagens). Em `comma_dot` o símbolo vem antes. */
export function formatMoney(n: number, prefs: Pick<FormatPrefs, "numberStyle">, currency: string): string {
  const sym = SYMBOL[currency] ?? currency;
  const num = formatNumber(Math.abs(n), prefs.numberStyle, 0);
  const sign = n < 0 && num !== "0" ? "-" : "";
  return prefs.numberStyle === "comma_dot" ? `${sign}${sym} ${num}` : `${sign}${num} ${sym}`;
}

/** Decompõe uma data. Datas sem hora ("2026-11-30") são tratadas como dia civil, sem fuso. */
function parts(d: string | Date): { y: number; m: number; day: number; h: number; min: number } | null {
  if (typeof d === "string") {
    const only = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
    if (only) return { y: +only[1], m: +only[2], day: +only[3], h: 0, min: 0 };
  }
  const x = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(x.getTime())) return null;
  return { y: x.getFullYear(), m: x.getMonth() + 1, day: x.getDate(), h: x.getHours(), min: x.getMinutes() };
}

const p2 = (n: number) => String(n).padStart(2, "0");

export function formatDate(d: string | Date, order: DateOrder): string {
  const p = parts(d);
  if (!p) return "—";
  if (order === "ymd") return `${p.y}-${p2(p.m)}-${p2(p.day)}`;
  if (order === "mdy") return `${p2(p.m)}/${p2(p.day)}/${p.y}`;
  return `${p2(p.day)}/${p2(p.m)}/${p.y}`;
}

export function formatTime(d: string | Date, clock: Clock): string {
  const p = parts(d);
  if (!p) return "—";
  if (clock === "24h") return `${p2(p.h)}:${p2(p.min)}`;
  const h12 = p.h % 12 === 0 ? 12 : p.h % 12;
  return `${h12}:${p2(p.min)} ${p.h < 12 ? "AM" : "PM"}`;
}

export function formatDateTime(d: string | Date, prefs: Pick<FormatPrefs, "dateOrder" | "clock">): string {
  const p = parts(d);
  if (!p) return "—";
  return `${formatDate(d, prefs.dateOrder)} ${formatTime(d, prefs.clock)}`;
}

/** Notação compacta para eixos de gráficos (1,2 mil / 3,4 M). */
export function formatCompact(n: number, style: NumberStyle, lang: string): string {
  const abs = Math.abs(n);
  const units = lang === "en" ? ["", "K", "M", "B"] : ["", " mil", " M", " mM"];
  let i = 0;
  let v = abs;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  const s = formatNumber(v, style, i === 0 ? 0 : 1);
  return `${n < 0 ? "-" : ""}${s}${units[i]}`;
}
