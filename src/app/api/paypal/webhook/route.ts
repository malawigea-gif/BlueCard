import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { captureOrder, verifyWebhook, type Capture } from "@/lib/payments/paypal";
import { applyCapture, applyPayPalOrder, setStatus } from "@/lib/payments/status";

export const dynamic = "force-dynamic";

// PayPal calls this address in the background (developer.paypal.com → your app → Webhooks → Add webhook,
// URL SITE_URL/api/paypal/webhook). Put the webhook's ID into PAYPAL_WEBHOOK_ID.
// Events used: CHECKOUT.ORDER.APPROVED, PAYMENT.CAPTURE.COMPLETED, PAYMENT.CAPTURE.PENDING,
// PAYMENT.CAPTURE.DENIED, PAYMENT.CAPTURE.REFUNDED, PAYMENT.CAPTURE.REVERSED.
// PayPal cannot reach "localhost" — while testing on your own computer the return page does the work instead.

type Event = {
  id: string;
  event_type: string;
  resource: {
    id: string;
    status?: string;
    custom_id?: string;
    invoice_id?: string;
    amount?: { currency_code: string; value: string };
    purchase_units?: { custom_id?: string; reference_id?: string }[];
    supplementary_data?: { related_ids?: { order_id?: string; capture_id?: string } };
    links?: { href: string; rel: string }[];
  };
};

export async function POST(req: Request) {
  let event: Event;
  try {
    event = await req.json();
  } catch {
    return new NextResponse("bad request", { status: 400 });
  }
  if (!(await verifyWebhook(req.headers, event))) {
    await audit("paypal", "payment.webhook.rejected", `${event?.event_type ?? "?"} ${event?.id ?? ""}`);
    return new NextResponse("invalid signature", { status: 400 });
  }

  const r = event.resource;
  // our order number travels as custom_id; fall back to the PayPal order ID
  const ourId = r.custom_id || r.invoice_id || r.purchase_units?.[0]?.custom_id;
  const paypalOrderId = event.event_type === "CHECKOUT.ORDER.APPROVED" ? r.id : r.supplementary_data?.related_ids?.order_id;
  const p =
    (ourId ? await db.payment.findUnique({ where: { orderId: ourId } }) : null) ??
    (paypalOrderId ? await db.payment.findUnique({ where: { paypalOrderId } }) : null) ??
    (event.event_type === "PAYMENT.CAPTURE.REFUNDED" || event.event_type === "PAYMENT.CAPTURE.REVERSED"
      ? await findByCaptureLink(r.links)
      : null);
  if (!p) return new NextResponse("ok (unknown order)"); // not ours — answer 200 so PayPal stops retrying

  switch (event.event_type) {
    case "CHECKOUT.ORDER.APPROVED":
      // the member approved but never came back to the site — take the money here
      if (p.status === "PENDING") await applyPayPalOrder(p.id, await captureOrder(r.id));
      break;
    case "PAYMENT.CAPTURE.COMPLETED":
    case "PAYMENT.CAPTURE.PENDING":
    case "PAYMENT.CAPTURE.DENIED":
      await applyCapture(p.id, r as Capture);
      break;
    case "PAYMENT.CAPTURE.REFUNDED":
      await setStatus(p.id, "REFUNDED", { message: "refunded in PayPal" });
      break;
    case "PAYMENT.CAPTURE.REVERSED":
      await setStatus(p.id, "CHARGEDBACK", { message: "reversed in PayPal" });
      break;
  }
  return new NextResponse("ok");
}

/** A refund's "up" link points at the capture it belongs to. */
async function findByCaptureLink(links?: { href: string; rel: string }[]) {
  const href = links?.find((l) => l.rel === "up")?.href;
  const captureId = href?.split("/").pop();
  return captureId ? db.payment.findFirst({ where: { paypalCaptureId: captureId } }) : null;
}
