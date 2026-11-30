/**
 * Contas a receber (vendas a prazo) e risco de atraso por cliente (spec 9.8: "atrasos de clientes").
 * O risco é uma estimativa explicável a partir do histórico de pagamentos da própria empresa,
 * nunca uma certeza nem uma decisão automática (não bloqueia vendas).
 */
import { and, eq, isNotNull, isNull, type SQL } from "drizzle-orm";
import { db } from "../db/client.js";
import { customers, salesOrders } from "../db/schema.js";
import { m, render, type Locale, type Msg } from "./messages.js";

const DAY = 86_400_000;
const dayStart = (d: string) => new Date(d + "T00:00:00Z");
/** Dias de atraso: 0 até ao fim do dia do vencimento. */
export const daysLate = (dueDate: string, at: Date) => Math.max(0, Math.floor((at.getTime() - dayStart(dueDate).getTime()) / DAY));

export type PaymentStatus = "paid" | "partial" | "open" | "overdue";
export function paymentStatus(o: { dueDate: string | null; total: number; amountPaid: number }, now = new Date()): { status: PaymentStatus; outstanding: number; daysOverdue: number } {
  const outstanding = Math.max(0, Math.round((o.total - o.amountPaid) * 100) / 100);
  if (outstanding === 0) return { status: "paid", outstanding: 0, daysOverdue: 0 };
  const overdue = o.dueDate ? daysLate(o.dueDate, now) : 0;
  if (overdue > 0) return { status: "overdue", outstanding, daysOverdue: overdue };
  return { status: o.amountPaid > 0 ? "partial" : "open", outstanding, daysOverdue: 0 };
}

export const AGING = [
  { key: "current", max: 0 },
  { key: "d1_30", max: 30 },
  { key: "d31_60", max: 60 },
  { key: "d61_90", max: 90 },
  { key: "d90_plus", max: Infinity },
] as const;
export const agingBucket = (daysOverdue: number) => AGING.find((b) => daysOverdue <= b.max)!.key;

type CreditSale = { customerId: string | null; dueDate: string; total: number; amountPaid: number; paidAt: Date | null };
export type CustomerRisk = {
  customerId: string;
  settled: number;
  onTime: number;
  onTimeRate: number | null;
  averageDaysLate: number;
  overdueAmount: number;
  maxDaysOverdue: number;
  level: "high" | "medium" | "low" | "unknown";
  reasons: Msg[];
};

/** Risco de atraso por cliente a partir das vendas a prazo (pagas e por pagar). */
export function riskByCustomer(sales: CreditSale[], now = new Date()): CustomerRisk[] {
  const by = new Map<string, CreditSale[]>();
  for (const s of sales) if (s.customerId) by.set(s.customerId, [...(by.get(s.customerId) ?? []), s]);
  const out: CustomerRisk[] = [];
  for (const [customerId, list] of by) {
    const settled = list.filter((s) => s.paidAt);
    const lateDays = settled.map((s) => daysLate(s.dueDate, s.paidAt!));
    const onTime = lateDays.filter((d) => d === 0).length;
    const late = lateDays.filter((d) => d > 0);
    const open = list.map((s) => ({ s, st: paymentStatus(s, now) })).filter((x) => x.st.status === "overdue");
    const overdueAmount = Math.round(open.reduce((a, x) => a + x.st.outstanding, 0) * 100) / 100;
    const maxDaysOverdue = Math.max(0, ...open.map((x) => x.st.daysOverdue));
    const rate = settled.length ? onTime / settled.length : null;
    const reasons: Msg[] = [];
    let level: CustomerRisk["level"] = "unknown";
    const pctOnTime = Math.round((rate ?? 1) * 100);
    if (maxDaysOverdue > 30) reasons.push(m("risk.reason.old_debt", { days: maxDaysOverdue }));
    if (rate !== null && settled.length >= 3 && rate < 0.5) reasons.push(m("risk.reason.low_on_time", { pct: pctOnTime }));
    if (reasons.length) level = "high";
    else if (open.length || (rate !== null && rate < 0.8 && settled.length >= 2)) {
      level = "medium";
      if (open.length) reasons.push(m("risk.reason.overdue_open", { count: open.length }));
      if (rate !== null && rate < 0.8) reasons.push(m("risk.reason.on_time", { pct: pctOnTime }));
    } else if (settled.length >= 2) {
      level = "low";
      reasons.push(m("risk.reason.good", { pct: pctOnTime, count: settled.length }));
    } else reasons.push(m("risk.reason.no_history"));
    out.push({
      customerId,
      settled: settled.length,
      onTime,
      onTimeRate: rate === null ? null : Math.round(rate * 100) / 100,
      averageDaysLate: late.length ? Math.round(late.reduce((a, b) => a + b, 0) / late.length) : 0,
      overdueAmount,
      maxDaysOverdue,
      level,
      reasons,
    });
  }
  const order = { high: 0, medium: 1, unknown: 2, low: 3 };
  return out.sort((a, b) => order[a.level] - order[b.level] || b.overdueAmount - a.overdueAmount);
}

/** Vendas a prazo da empresa (no âmbito de unidades indicado). */
async function creditSales(tenantId: string, scope?: SQL) {
  return db.select({ id: salesOrders.id, number: salesOrders.number, customerId: salesOrders.customerId, customer: customers.name, soldAt: salesOrders.soldAt, dueDate: salesOrders.dueDate, total: salesOrders.total, amountPaid: salesOrders.amountPaid, paidAt: salesOrders.paidAt })
    .from(salesOrders).leftJoin(customers, eq(customers.id, salesOrders.customerId))
    .where(and(eq(salesOrders.tenantId, tenantId), eq(salesOrders.status, "confirmed"), isNull(salesOrders.deletedAt), isNotNull(salesOrders.dueDate), scope));
}

export async function receivables(tenantId: string, scope?: SQL, now = new Date()) {
  const rows = (await creditSales(tenantId, scope)).map((r) => ({ ...r, dueDate: r.dueDate!, ...paymentStatus({ dueDate: r.dueDate, total: r.total, amountPaid: r.amountPaid }, now) }));
  const open = rows.filter((r) => r.status !== "paid").sort((a, b) => b.daysOverdue - a.daysOverdue || a.dueDate.localeCompare(b.dueDate));
  const aging = Object.fromEntries(AGING.map((b) => [b.key, 0])) as Record<(typeof AGING)[number]["key"], number>;
  for (const r of open) aging[agingBucket(r.daysOverdue)] = Math.round((aging[agingBucket(r.daysOverdue)] + r.outstanding) * 100) / 100;
  const total = Math.round(open.reduce((a, r) => a + r.outstanding, 0) * 100) / 100;
  const overdue = Math.round(open.filter((r) => r.status === "overdue").reduce((a, r) => a + r.outstanding, 0) * 100) / 100;
  return { total, overdue, aging, items: open };
}

export async function customerRisk(tenantId: string, scope?: SQL, now = new Date(), locale: Locale = "pt") {
  const rows = await creditSales(tenantId, scope);
  const names = new Map(rows.map((r) => [r.customerId, r.customer]));
  return {
    method: render(m("risk.method"), locale),
    limitations: [render(m("risk.limit.estimate"), locale), render(m("risk.limit.history"), locale)],
    customers: riskByCustomer(rows.map((r) => ({ customerId: r.customerId, dueDate: r.dueDate!, total: r.total, amountPaid: r.amountPaid, paidAt: r.paidAt })), now).map((c) => ({
      ...c,
      reasons: c.reasons.map((x) => render(x, locale)),
      name: names.get(c.customerId) ?? "—",
    })),
  };
}
