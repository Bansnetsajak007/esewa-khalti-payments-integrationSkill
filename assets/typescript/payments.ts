/**
 * eSewa + Khalti — framework-agnostic provider modules.
 *
 * Dependency-free (node:crypto + global fetch, Node 18+). Adapt naming, error
 * types and logging to the host codebase rather than pasting verbatim; the
 * value here is the field ordering, unit handling and verification logic, not
 * the surface API.
 *
 * The unit split is the thing to preserve: eSewa works in RUPEES, Khalti works
 * in INTEGER PAISA. Keep money in paisa internally and convert at the edges.
 */

import crypto from "node:crypto";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export const ESEWA_URLS = {
  sandbox: {
    form: "https://rc-epay.esewa.com.np/api/epay/main/v2/form",
    status: "https://rc.esewa.com.np/api/epay/transaction/status/",
  },
  production: {
    form: "https://epay.esewa.com.np/api/epay/main/v2/form",
    status: "https://esewa.com.np/api/epay/transaction/status/",
  },
} as const;

export const KHALTI_URLS = {
  sandbox: { base: "https://dev.khalti.com/api/v2/" },
  production: { base: "https://khalti.com/api/v2/" },
} as const;

export type Env = "sandbox" | "production";

// ---------------------------------------------------------------------------
// Money
// ---------------------------------------------------------------------------

/** Rupees -> integer paisa. Rounds to avoid float drift (1.15 * 100 = 114.999…). */
export const toPaisa = (rupees: number): number => Math.round(rupees * 100);

/**
 * Paisa -> the plain rupee string eSewa expects.
 *
 * Deliberately avoids toLocaleString/Intl: those insert thousands separators,
 * which break the HMAC and are rejected as a number. Whatever string this
 * returns must be BOTH signed and posted -- never re-format it in between.
 */
export const toRupeeString = (paisa: number): string => (paisa / 100).toFixed(2).replace(/\.00$/, "");

// ---------------------------------------------------------------------------
// eSewa
// ---------------------------------------------------------------------------

export interface EsewaConfig {
  productCode: string; // "EPAYTEST" in sandbox
  secretKey: string;
  env: Env;
}

export interface EsewaFormFields {
  amount: string;
  tax_amount: string;
  total_amount: string;
  transaction_uuid: string;
  product_code: string;
  product_service_charge: string;
  product_delivery_charge: string;
  success_url: string;
  failure_url: string;
  signed_field_names: string;
  signature: string;
}

const hmacBase64 = (message: string, secret: string): string =>
  crypto.createHmac("sha256", secret).update(message, "utf8").digest("base64");

/**
 * Build the signed message: `k=v,k=v` in the exact order of signedFieldNames,
 * no whitespace. Order and formatting are both load-bearing.
 */
const esewaMessage = (fields: Record<string, string>, signedFieldNames: string): string =>
  signedFieldNames
    .split(",")
    .map((name) => `${name}=${fields[name]}`)
    .join(",");

/**
 * eSewa accepts alphanumerics and hyphens only. Colons (ISO timestamps),
 * underscores and dots are rejected -- which is why this is generated rather
 * than derived from a date string.
 */
export const generateTransactionUuid = (prefix = "TXN"): string => {
  const safe = prefix.replace(/[^a-zA-Z0-9]/g, "");
  return `${safe}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
};

/**
 * Produce the field set for the checkout form. The caller renders these as
 * hidden inputs and submits to `formUrl` -- this is a browser form POST, not a
 * fetch call; the response is a page the user must see.
 *
 * `amountPaisa` should come from your own database, never from the request body.
 */
export function buildEsewaCheckout(
  config: EsewaConfig,
  params: {
    amountPaisa: number;
    transactionUuid: string;
    successUrl: string;
    failureUrl: string;
    taxPaisa?: number;
    serviceChargePaisa?: number;
    deliveryChargePaisa?: number;
  }
): { formUrl: string; fields: EsewaFormFields } {
  const {
    amountPaisa,
    transactionUuid,
    successUrl,
    failureUrl,
    taxPaisa = 0,
    serviceChargePaisa = 0,
    deliveryChargePaisa = 0,
  } = params;

  if (!/^[a-zA-Z0-9-]+$/.test(transactionUuid)) {
    throw new Error(
      `transaction_uuid "${transactionUuid}" is invalid: alphanumerics and hyphens only`
    );
  }

  // eSewa validates this sum independently of the signature.
  const totalPaisa = amountPaisa + taxPaisa + serviceChargePaisa + deliveryChargePaisa;

  const signedFieldNames = "total_amount,transaction_uuid,product_code";

  const base = {
    amount: toRupeeString(amountPaisa),
    tax_amount: toRupeeString(taxPaisa),
    total_amount: toRupeeString(totalPaisa),
    transaction_uuid: transactionUuid,
    product_code: config.productCode,
    product_service_charge: toRupeeString(serviceChargePaisa),
    product_delivery_charge: toRupeeString(deliveryChargePaisa),
    success_url: successUrl,
    failure_url: failureUrl,
    signed_field_names: signedFieldNames,
  };

  // Signed from the same object that gets posted -- the only way to guarantee
  // the values are byte-identical.
  const signature = hmacBase64(esewaMessage(base, signedFieldNames), config.secretKey);

  return { formUrl: ESEWA_URLS[config.env].form, fields: { ...base, signature } };
}

export interface EsewaCallbackPayload {
  transaction_code: string;
  status: string;
  total_amount: string;
  transaction_uuid: string;
  product_code: string;
  signed_field_names: string;
  signature: string;
}

/** Decode the base64 `?data=` parameter, tolerating query-string mangling. */
export function decodeEsewaCallback(data: string): EsewaCallbackPayload {
  const cleaned = data.trim().replace(/ /g, "+");
  const padded = cleaned + "=".repeat((4 - (cleaned.length % 4)) % 4);
  return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
}

/**
 * Verify the callback's own signature.
 *
 * The message is rebuilt from the payload's own signed_field_names, in that
 * order. The final field is signed_field_names itself, whose value contains
 * commas -- that is correct, do not escape them. total_amount may arrive as
 * "1,000.0"; hash it exactly as received.
 *
 * Authenticity only. A genuine payload can still be replayed, so this never
 * substitutes for the status check plus a uniqueness constraint.
 */
export function verifyEsewaCallback(payload: EsewaCallbackPayload, secretKey: string): boolean {
  const expected = hmacBase64(
    esewaMessage(payload as unknown as Record<string, string>, payload.signed_field_names),
    secretKey
  );
  const a = Buffer.from(expected);
  const b = Buffer.from(payload.signature ?? "");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export type EsewaStatus =
  | "COMPLETE" | "PENDING" | "AMBIGUOUS" | "NOT_FOUND"
  | "CANCELED" | "FULL_REFUND" | "PARTIAL_REFUND";

export interface EsewaStatusResponse {
  product_code: string;
  transaction_uuid: string;
  total_amount: number;
  status: EsewaStatus;
  ref_id: string | null;
}

/**
 * The authoritative check. `totalAmount` must match what was originally
 * submitted or eSewa reports the transaction as missing.
 */
export async function checkEsewaStatus(
  config: EsewaConfig,
  transactionUuid: string,
  totalAmount: string
): Promise<EsewaStatusResponse> {
  const url = new URL(ESEWA_URLS[config.env].status);
  url.searchParams.set("product_code", config.productCode);
  url.searchParams.set("total_amount", totalAmount);
  url.searchParams.set("transaction_uuid", transactionUuid);

  const res = await fetch(url, { headers: { Accept: "application/json" } });
  const body = await res.text();

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // Usually a wrong status host -- several sandbox hosts circulate and not
    // all stayed live. See references/esewa.md.
    throw new Error(`eSewa status check returned non-JSON (HTTP ${res.status}): ${body.slice(0, 200)}`);
  }

  if ((parsed as { code?: number }).code === 0) {
    throw new Error("eSewa status service unavailable -- retry with backoff, do not mark failed");
  }
  return parsed as EsewaStatusResponse;
}

// ---------------------------------------------------------------------------
// Khalti
// ---------------------------------------------------------------------------

export interface KhaltiConfig {
  secretKey: string; // server-side only, never bundled
  env: Env;
}

export interface KhaltiInitiateResponse {
  pidx: string;
  payment_url: string;
  expires_at: string;
  expires_in: number;
}

async function khaltiPost<T>(config: KhaltiConfig, path: string, body: unknown): Promise<T> {
  const res = await fetch(`${KHALTI_URLS[config.env].base}${path}`, {
    method: "POST",
    headers: {
      // The "Key " prefix is mandatory; without it Khalti reports missing
      // credentials rather than a bad key.
      Authorization: `Key ${config.secretKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  const text = await res.text();
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Khalti ${path} returned non-JSON (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }

  // Expired and "User canceled" come back as HTTP 400 with a valid body, so
  // callers need the parsed payload rather than a thrown error.
  if (!res.ok && !parsed?.status) {
    throw new Error(`Khalti ${path} failed (HTTP ${res.status}): ${JSON.stringify(parsed)}`);
  }
  return parsed as T;
}

/** `amountPaisa` must be an integer >= 1000 (Rs 10) and sourced from your DB. */
export async function initiateKhaltiPayment(
  config: KhaltiConfig,
  params: {
    amountPaisa: number;
    purchaseOrderId: string;
    purchaseOrderName: string;
    returnUrl: string;
    websiteUrl: string;
    customerInfo?: { name?: string; email?: string; phone?: string };
    /** Any `merchant_`-prefixed key is echoed back on lookup -- handy for correlation IDs. */
    extra?: Record<string, string>;
  }
): Promise<KhaltiInitiateResponse> {
  if (!Number.isInteger(params.amountPaisa)) {
    throw new Error(`Khalti amount must be an integer in paisa, got ${params.amountPaisa}`);
  }
  if (params.amountPaisa < 1000) {
    throw new Error(
      `Khalti minimum is Rs 10 (1000 paisa), got ${params.amountPaisa} -- did you pass rupees?`
    );
  }

  return khaltiPost<KhaltiInitiateResponse>(config, "epayment/initiate/", {
    return_url: params.returnUrl,
    website_url: params.websiteUrl,
    amount: params.amountPaisa,
    purchase_order_id: params.purchaseOrderId,
    purchase_order_name: params.purchaseOrderName,
    ...(params.customerInfo ? { customer_info: params.customerInfo } : {}),
    ...(params.extra ?? {}),
  });
}

export type KhaltiStatus =
  | "Completed" | "Pending" | "Initiated" | "Refunded"
  | "Partially Refunded" | "Expired" | "User canceled";

export interface KhaltiLookupResponse {
  pidx: string;
  total_amount: number; // paisa
  status: KhaltiStatus;
  transaction_id: string | null;
  fee: number;
  refunded: boolean;
  purchase_order_id?: string;
}

/**
 * The authoritative check. The redirect query parameters are unsigned and
 * forgeable -- take only `pidx` from them and call this.
 */
export const lookupKhaltiPayment = (config: KhaltiConfig, pidx: string) =>
  khaltiPost<KhaltiLookupResponse>(config, "epayment/lookup/", { pidx });

// ---------------------------------------------------------------------------
// Shared verification result
// ---------------------------------------------------------------------------

export type VerificationResult =
  | { outcome: "paid"; providerRef: string; amountPaisa: number }
  | { outcome: "pending" }        // hold: re-check later, never fulfil, never hard-fail
  | { outcome: "failed"; reason: string }
  | { outcome: "mismatch"; reason: string }; // treat as fraud; log loudly

/** Amount comparison happens in integer paisa -- never compare floats. */
export function evaluateKhalti(
  lookup: KhaltiLookupResponse,
  expectedAmountPaisa: number
): VerificationResult {
  if (lookup.status === "Pending" || lookup.status === "Initiated") return { outcome: "pending" };
  if (lookup.status !== "Completed") return { outcome: "failed", reason: lookup.status };
  if (lookup.refunded) return { outcome: "failed", reason: "Refunded" };
  if (lookup.total_amount !== expectedAmountPaisa) {
    return {
      outcome: "mismatch",
      reason: `expected ${expectedAmountPaisa} paisa, gateway reported ${lookup.total_amount}`,
    };
  }
  return {
    outcome: "paid",
    providerRef: lookup.transaction_id ?? lookup.pidx,
    amountPaisa: lookup.total_amount,
  };
}

export function evaluateEsewa(
  status: EsewaStatusResponse,
  expectedAmountPaisa: number
): VerificationResult {
  if (status.status === "PENDING" || status.status === "AMBIGUOUS") return { outcome: "pending" };
  if (status.status !== "COMPLETE") return { outcome: "failed", reason: status.status };

  // eSewa returns a float; compare in integer paisa to avoid drift.
  const actualPaisa = Math.round(Number(String(status.total_amount).replace(/,/g, "")) * 100);
  if (actualPaisa !== expectedAmountPaisa) {
    return {
      outcome: "mismatch",
      reason: `expected ${expectedAmountPaisa} paisa, gateway reported ${actualPaisa}`,
    };
  }
  return {
    outcome: "paid",
    providerRef: status.ref_id ?? status.transaction_uuid,
    amountPaisa: actualPaisa,
  };
}
