import "server-only";

// PayPal Checkout (Orders API v2) — https://developer.paypal.com/docs/api/orders/v2/
// Settings come from .env:
//   PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET   (developer.paypal.com → Apps & Credentials → your app)
//   PAYPAL_SANDBOX="true"                    (test mode; set "false" for real payments with the Live app's keys)
//   PAYPAL_WEBHOOK_ID                        (optional but recommended — the ID of the webhook added to the app for
//                                             SITE_URL/api/paypal/webhook; lets PayPal tell the site about payments,
//                                             refunds and reversals even when the member closes the browser)
//   SITE_URL                                 (public address of the site, e.g. https://bluepathgermany.com)
//
// Flow: the site creates an order → the member approves it on paypal.com (PayPal account or card) → PayPal sends
// the member back to /profile/pay/<orderId> → the site captures the order (this is when the money is taken).

const env = (k: string) => (process.env[k] ?? "").trim();

export function paypalConfig() {
  const sandbox = env("PAYPAL_SANDBOX").toLowerCase() !== "false";
  return {
    clientId: env("PAYPAL_CLIENT_ID"),
    clientSecret: env("PAYPAL_CLIENT_SECRET"),
    webhookId: env("PAYPAL_WEBHOOK_ID"),
    siteUrl: (env("SITE_URL") || "http://localhost:3000").replace(/\/+$/, ""),
    sandbox,
    api: sandbox ? "https://api-m.sandbox.paypal.com" : "https://api-m.paypal.com",
  };
}

export function paypalReady() {
  const c = paypalConfig();
  return !!(c.clientId && c.clientSecret);
}

export class PayPalError extends Error {
  constructor(message: string, public status: number, public issue?: string, public debugId?: string) {
    super(message);
  }
}

let cachedToken: { value: string; expires: number; key: string } | null = null;

async function accessToken() {
  const c = paypalConfig();
  const key = `${c.api}|${c.clientId}`;
  if (cachedToken && cachedToken.key === key && cachedToken.expires > Date.now() + 60_000) return cachedToken.value;
  const res = await fetch(`${c.api}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${c.clientId}:${c.clientSecret}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
    cache: "no-store",
  });
  if (!res.ok) throw new PayPalError(`PayPal login failed (${res.status}) — check PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET / PAYPAL_SANDBOX`, res.status);
  const body = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = { value: body.access_token, expires: Date.now() + body.expires_in * 1000, key };
  return body.access_token;
}

async function call<T>(method: "GET" | "POST", path: string, body?: unknown, requestId?: string): Promise<T> {
  const c = paypalConfig();
  const res = await fetch(`${c.api}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${await accessToken()}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
      ...(requestId ? { "PayPal-Request-Id": requestId } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) {
    const issue = json?.details?.[0]?.issue as string | undefined;
    throw new PayPalError(`PayPal ${method} ${path} failed (${res.status}${issue ? ` ${issue}` : ""})`, res.status, issue, json?.debug_id);
  }
  return json as T;
}

type Money = { currency_code: string; value: string };
export type Capture = { id: string; status: string; amount: Money; custom_id?: string; invoice_id?: string; status_details?: { reason?: string } };
export type PayPalOrder = {
  id: string;
  status: "CREATED" | "SAVED" | "APPROVED" | "VOIDED" | "COMPLETED" | "PAYER_ACTION_REQUIRED";
  links?: { href: string; rel: string }[];
  purchase_units?: { reference_id?: string; custom_id?: string; amount?: Money; payments?: { captures?: Capture[] } }[];
  payment_source?: Record<string, unknown>;
};

/** Creates a PayPal order for one of our payments and returns it with the link the member must open. */
export async function createOrder(o: { orderId: string; amount: string; currency: string; description: string; locale: "en" | "de"; email?: string }) {
  const c = paypalConfig();
  const order = await call<PayPalOrder>("POST", "/v2/checkout/orders", {
    intent: "CAPTURE",
    purchase_units: [{
      reference_id: o.orderId,
      custom_id: o.orderId,
      invoice_id: o.orderId,
      description: o.description.slice(0, 127),
      soft_descriptor: "BLUEPATH",
      amount: { currency_code: o.currency, value: o.amount },
    }],
    payment_source: {
      paypal: {
        ...(o.email ? { email_address: o.email } : {}),
        experience_context: {
          brand_name: "Blue Path Way To Germany",
          locale: o.locale === "de" ? "de-DE" : "en-US",
          shipping_preference: "NO_SHIPPING",
          user_action: "PAY_NOW",
          return_url: `${c.siteUrl}/profile/pay/${o.orderId}?from=return`,
          cancel_url: `${c.siteUrl}/profile/pay/${o.orderId}?from=cancel`,
        },
      },
    },
  }, `create-${o.orderId}`);
  const approveUrl = order.links?.find((l) => l.rel === "payer-action" || l.rel === "approve")?.href;
  if (!approveUrl) throw new PayPalError("PayPal did not return an approval link", 500);
  return { id: order.id, approveUrl };
}

export async function getOrder(paypalOrderId: string) {
  return call<PayPalOrder>("GET", `/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}`);
}

/**
 * Takes the money for an approved order. Safe to call more than once: the same request ID makes PayPal return
 * the first result, and an order that is already captured is simply read back.
 */
export async function captureOrder(paypalOrderId: string): Promise<PayPalOrder> {
  try {
    return await call<PayPalOrder>("POST", `/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}/capture`, {}, `capture-${paypalOrderId}`);
  } catch (e) {
    if (e instanceof PayPalError && e.issue === "ORDER_ALREADY_CAPTURED") return getOrder(paypalOrderId);
    throw e;
  }
}

export function firstCapture(order: PayPalOrder) {
  return order.purchase_units?.[0]?.payments?.captures?.[0] ?? null;
}

/** "PayPal" or "Card" — how the member paid, for the payment list. */
export function paymentMethod(order: PayPalOrder) {
  const src = Object.keys(order.payment_source ?? {})[0];
  return src === "card" ? "CARD" : src ? src.toUpperCase() : "PAYPAL";
}

/** Checks with PayPal that a webhook call really comes from PayPal (needs PAYPAL_WEBHOOK_ID). */
export async function verifyWebhook(headers: Headers, event: unknown) {
  const c = paypalConfig();
  if (!c.webhookId) return false;
  const h = (k: string) => headers.get(k) ?? "";
  try {
    const r = await call<{ verification_status: string }>("POST", "/v1/notifications/verify-webhook-signature", {
      auth_algo: h("paypal-auth-algo"),
      cert_url: h("paypal-cert-url"),
      transmission_id: h("paypal-transmission-id"),
      transmission_sig: h("paypal-transmission-sig"),
      transmission_time: h("paypal-transmission-time"),
      webhook_id: c.webhookId,
      webhook_event: event,
    });
    return r.verification_status === "SUCCESS";
  } catch {
    return false;
  }
}
