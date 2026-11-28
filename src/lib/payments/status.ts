import "server-only";
import { db } from "@/lib/db";
import { notify } from "@/lib/notify";
import { audit } from "@/lib/audit";
import { makeT, DEFAULT_LOCALE } from "@/lib/i18n/dict";
import { FEES, JOB_FEE_INTERVIEWS, JOB_FEE_VALID_DAYS, amountString, fmtMoney, type FeeKind } from "./config";
import { firstCapture, paymentMethod, type PayPalOrder } from "./paypal";

export type JobFeeState = {
  /** the fee that currently covers new interviews, if any */
  active: { id: number; paidAt: Date; validUntil: Date; used: number; left: number } | null;
  /** why the last paid fee no longer counts */
  ended: "time" | "interviews" | null;
  everPaid: boolean;
};

export async function getJobFee(userId: number, now = new Date()): Promise<JobFeeState> {
  const paid = await db.payment.findMany({
    where: { userId, kind: "JOB_MATCHING", status: "PAID" },
    orderBy: { paidAt: "desc" },
    include: { _count: { select: { interviews: true } } },
  });
  let ended: JobFeeState["ended"] = null;
  for (const p of paid) {
    const validUntil = p.validUntil ?? new Date((p.paidAt ?? p.createdAt).getTime() + JOB_FEE_VALID_DAYS * 86_400_000);
    const used = p._count.interviews;
    if (validUntil <= now) { ended ??= "time"; continue; }
    if (used >= JOB_FEE_INTERVIEWS) { ended ??= "interviews"; continue; }
    return { active: { id: p.id, paidAt: p.paidAt ?? p.createdAt, validUntil, used, left: JOB_FEE_INTERVIEWS - used }, ended: null, everPaid: true };
  }
  return { active: null, ended, everPaid: paid.length > 0 };
}

export async function visaFeePaid(userId: number) {
  return (await db.payment.count({ where: { userId, kind: "VISA", status: "PAID" } })) > 0;
}

/** Is the member at the step where this fee has to be paid, and not covered yet? */
export async function feeDue(userId: number, stage: number, kind: FeeKind) {
  if (stage !== FEES[kind].stage) return false;
  return kind === "JOB_MATCHING" ? !(await getJobFee(userId)).active : !(await visaFeePaid(userId));
}

type PaidInfo = { method?: string | null; captureId?: string | null; message?: string | null; reference?: string | null; recordedBy?: string | null };

/** Marks a payment as paid (only once) and tells the member. */
export async function markPaid(paymentId: number, info: PaidInfo) {
  const p = await db.payment.findUnique({ where: { id: paymentId }, include: { user: { include: { registration: true } } } });
  if (!p || p.status === "PAID") return p;
  const paidAt = new Date();
  const validUntil = p.kind === "JOB_MATCHING" ? new Date(paidAt.getTime() + JOB_FEE_VALID_DAYS * 86_400_000) : null;
  const { count } = await db.payment.updateMany({
    where: { id: p.id, status: { not: "PAID" } },
    data: {
      status: "PAID", paidAt, validUntil,
      method: info.method ?? p.method, paypalCaptureId: info.captureId ?? p.paypalCaptureId,
      statusMessage: info.message ?? p.statusMessage, reference: info.reference ?? p.reference, recordedBy: info.recordedBy ?? p.recordedBy,
    },
  });
  if (count) {
    const t = makeT(DEFAULT_LOCALE);
    const amount = fmtMoney(p.amountCents, p.currency, DEFAULT_LOCALE);
    const r = p.user.registration;
    await notify({ email: r?.email ?? p.user.email, phone: r?.phone ?? p.user.phone, name: r?.fullName ?? p.user.name }, t("notify.paidSubject"), t("notify.paidBody", { amount, item: t(`pay.kind.${p.kind as FeeKind}`) }));
    await audit(info.recordedBy || p.user.email, "payment.paid", `${p.orderId} ${p.kind} ${amountString(p.amountCents)} ${p.currency}${info.method ? ` (${info.method})` : ""}`);
  }
  return db.payment.findUnique({ where: { id: p.id } });
}

/** Changes a payment to CANCELLED / FAILED / REFUNDED / CHARGEDBACK. A paid order only changes when the money goes back. */
export async function setStatus(paymentId: number, status: "CANCELLED" | "FAILED" | "REFUNDED" | "CHARGEDBACK", info: PaidInfo & { actor?: string } = {}) {
  const p = await db.payment.findUnique({ where: { id: paymentId } });
  if (!p || p.status === status) return p;
  const moneyBack = status === "REFUNDED" || status === "CHARGEDBACK";
  if (p.status === "PAID" && !moneyBack) return p;
  if (p.status !== "PAID" && moneyBack) return p;
  await db.payment.update({ where: { id: p.id }, data: { status, statusMessage: info.message ?? p.statusMessage, paypalCaptureId: info.captureId ?? p.paypalCaptureId } });
  if (moneyBack) await audit(info.actor ?? "paypal", `payment.${status.toLowerCase()}`, p.orderId);
  return db.payment.findUnique({ where: { id: p.id } });
}

/**
 * Brings our payment in line with a PayPal order (after capture, or when reading it back).
 * Only marks it paid when the captured amount and currency are exactly the fee.
 */
export async function applyPayPalOrder(paymentId: number, order: PayPalOrder) {
  const p = await db.payment.findUnique({ where: { id: paymentId } });
  if (!p) return null;
  const cap = firstCapture(order);
  if (!cap) return order.status === "VOIDED" ? setStatus(p.id, "CANCELLED", { message: "PayPal order voided" }) : p;
  const info = { method: paymentMethod(order), captureId: cap.id, message: cap.status_details?.reason ?? null };
  return applyCapture(p.id, cap, info);
}

/** Handles one PayPal capture (from the capture call or from a webhook). */
export async function applyCapture(paymentId: number, cap: { id: string; status: string; amount?: { currency_code: string; value: string } }, info: PaidInfo = {}) {
  const p = await db.payment.findUnique({ where: { id: paymentId } });
  if (!p) return null;
  const amountOk = !!cap.amount && Number(cap.amount.value).toFixed(2) === amountString(p.amountCents) && cap.amount.currency_code === p.currency;
  const withId = { ...info, captureId: cap.id };
  switch (cap.status) {
    case "COMPLETED":
      if (!amountOk) {
        await audit("paypal", "payment.mismatch", `${p.orderId}: ${cap.amount?.value} ${cap.amount?.currency_code}`);
        return db.payment.update({ where: { id: p.id }, data: { paypalCaptureId: cap.id, statusMessage: "amount mismatch — check in PayPal" } });
      }
      return markPaid(p.id, withId);
    case "DECLINED":
    case "FAILED":
      return setStatus(p.id, "FAILED", withId);
    case "REFUNDED":
    case "PARTIALLY_REFUNDED":
      return setStatus(p.id, "REFUNDED", withId);
    default: // PENDING — PayPal is still checking the payment; the webhook brings the result
      return db.payment.update({ where: { id: p.id }, data: { paypalCaptureId: cap.id, statusMessage: info.message ?? p.statusMessage } });
  }
}
