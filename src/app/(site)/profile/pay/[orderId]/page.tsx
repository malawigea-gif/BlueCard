import Link from "next/link";
import { notFound } from "next/navigation";
import { db } from "@/lib/db";
import { requireUser } from "@/lib/auth";
import { getT } from "@/lib/i18n/server";
import { fmtDate } from "@/lib/i18n/dict";
import { fmtMoney, type FeeKind } from "@/lib/payments/config";
import { captureOrder, getOrder } from "@/lib/payments/paypal";
import { applyPayPalOrder, setStatus } from "@/lib/payments/status";
import { AutoRefresh } from "@/components/payments/AutoRefresh";

export const dynamic = "force-dynamic";

export async function generateMetadata() {
  const { t } = await getT();
  return { title: t("pay.statusTitle") };
}

/** Where PayPal sends the member back to (return_url / cancel_url), and the receipt of a payment. */
export default async function PaymentStatus({ params, searchParams }: { params: Promise<{ orderId: string }>; searchParams: Promise<{ from?: string }> }) {
  const s = await requireUser();
  const [{ orderId }, sp] = await Promise.all([params, searchParams]);
  let p = await db.payment.findUnique({ where: { orderId } });
  if (!p || p.userId !== s.uid) notFound();
  const { t, locale } = await getT();

  if (p.status === "PENDING" && sp.from === "cancel") {
    p = (await setStatus(p.id, "CANCELLED", { message: "cancelled on PayPal" })) ?? p;
  } else if (p.status === "PENDING" && p.paypalOrderId) {
    // the member approved the payment on PayPal — take the money now (safe to repeat), or read back the result
    try {
      const order = await getOrder(p.paypalOrderId);
      const done = order.status === "APPROVED" ? await captureOrder(p.paypalOrderId) : order;
      p = (await applyPayPalOrder(p.id, done)) ?? p;
    } catch (e) {
      console.error("[paypal] capture", orderId, e);
      const issue = (e as { issue?: string }).issue;
      // card or PayPal balance refused — the member can try again with another way to pay
      if (issue === "INSTRUMENT_DECLINED" || issue === "PAYER_ACTION_REQUIRED") p = (await setStatus(p.id, "FAILED", { message: issue })) ?? p;
    }
  }

  const item = t(`pay.kind.${p.kind as FeeKind}`);
  const look = {
    PAID: { icon: "✓", ring: "bg-emerald-100 text-emerald-700", title: t("pay.paidTitle"), text: t("pay.paidText") },
    PENDING: { icon: "…", ring: "bg-amber-100 text-amber-700", title: t("pay.pendingTitle"), text: t("pay.pendingText") },
    CANCELLED: { icon: "✕", ring: "bg-slate-100 text-slate-600", title: t("pay.cancelledTitle"), text: t("pay.tryAgainText") },
    FAILED: { icon: "!", ring: "bg-red-100 text-red-700", title: t("pay.failedTitle"), text: t("pay.tryAgainText") },
    REFUNDED: { icon: "↺", ring: "bg-slate-100 text-slate-600", title: t("pay.refundedTitle"), text: t("pay.refundedText") },
    CHARGEDBACK: { icon: "!", ring: "bg-red-100 text-red-700", title: t("pay.chargedBackTitle"), text: t("pay.contactOffice") },
  }[p.status] ?? { icon: "?", ring: "bg-slate-100 text-slate-600", title: p.status, text: "" };

  return (
    <div className="mx-auto max-w-lg px-4 py-12">
      <div className="card p-8 text-center">
        <div className={`mx-auto flex h-14 w-14 items-center justify-center rounded-full text-2xl font-bold ${look.ring}`}>{look.icon}</div>
        <h1 className="mt-4 text-2xl font-bold text-navy-900">{look.title}</h1>
        <p className="mt-2 text-sm leading-6 text-slate-600">{look.text}</p>
        <dl className="mt-6 divide-y divide-slate-100 rounded-lg border border-slate-200 text-left text-sm">
          {[
            [t("pay.item"), item],
            [t("pay.amount"), fmtMoney(p.amountCents, p.currency, locale)],
            [t("pay.orderId"), p.orderId],
            ...(p.paypalCaptureId ? [[t("pay.transactionId"), p.paypalCaptureId]] : []),
            ...(p.paidAt ? [[t("pay.paidOn"), fmtDate(p.paidAt, locale)]] : []),
            ...(p.validUntil ? [[t("pay.validUntil"), fmtDate(p.validUntil, locale)]] : []),
          ].map(([k, v]) => (
            <div key={k} className="flex justify-between gap-4 px-4 py-2.5"><dt className="text-slate-500">{k}</dt><dd className="font-medium text-slate-900">{v}</dd></div>
          ))}
        </dl>
        <Link href="/profile#fees" className="btn-primary mt-6 w-full">{t("pay.backProfile")}</Link>
      </div>
      {p.status === "PENDING" && <AutoRefresh />}
    </div>
  );
}
