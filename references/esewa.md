# eSewa ePay v2 — Reference

Source: https://developer.esewa.com.np/pages/Epay (and `/pages/Intent`)

Contents: [Endpoints](#endpoints) · [Credentials](#credentials) · [Signature](#signature-generation) · [Initiating](#initiating-a-payment) · [Callback](#the-success-callback) · [Verifying the response signature](#verifying-the-response-signature) · [Status check](#status-check-api) · [Intent / deeplink](#intent-payment-mobile) · [Field reference](#request-field-reference)

---

## Endpoints

| Purpose | Sandbox (RC/UAT) | Production |
|---|---|---|
| Checkout form POST | `https://rc-epay.esewa.com.np/api/epay/main/v2/form` | `https://epay.esewa.com.np/api/epay/main/v2/form` |
| Transaction status check | `https://rc.esewa.com.np/api/epay/transaction/status/` | `https://esewa.com.np/api/epay/transaction/status/` |
| Intent: book payment | `https://rc-checkout.esewa.com.np/api/client/intent/payment/book` | provided by eSewa on onboarding |
| Intent: status | `https://rc-checkout.esewa.com.np/api/client/intent/payment/status` | provided by eSewa |
| Intent: cancel | `https://rc-checkout.esewa.com.np/api/client/intent/payment/cancel` | provided by eSewa |

> **Status-check host warning.** Three sandbox hosts for the status endpoint circulate in blog posts and SDKs: `rc.esewa.com.np` (what the current official docs specify), `rc-epay.esewa.com.np`, and `uat.esewa.com.np`. They have not all stayed live. Put the status URL in an env var so it can be swapped without a code change, and if status checks 404 or hang, try the alternates before assuming your parameters are wrong. Production is `esewa.com.np`; some older integrations use `epay.esewa.com.np` for status and report it working.

## Credentials

**Sandbox / UAT**

- Merchant (product) code: `EPAYTEST`
- Secret key: `8gBm/:&EnhH.1/q` — note the `&` and `:`; do not URL-encode or trim it
- Test eSewa IDs: `9806800001` … `9806800005`, also `9711111111` … `9711111114`
- Password: `Nepal@123` · MPIN: `1122` · OTP/token: `123456`

**Production** — merchant code and secret key are issued by eSewa after merchant onboarding at https://merchant.esewa.com.np. Currency is NPR only.

## Signature generation

HMAC-SHA256, base64-encoded output.

The message is a comma-joined list of `key=value` pairs, in the exact order given by `signed_field_names`, with **no whitespace anywhere**:

```
total_amount=100,transaction_uuid=11-201-13,product_code=EPAYTEST
```

Signed with the secret key as a raw text key, digest base64-encoded:

```
4Ov7pCI1zIOdwtV2BRMUNjz1upIlT/COTxfLhWvVurE=
```

Reference implementations:

```javascript
// Node — no dependencies
import crypto from "node:crypto";
const signature = crypto.createHmac("sha256", secret).update(message).digest("base64");
```

```python
import hmac, hashlib, base64
signature = base64.b64encode(
    hmac.new(secret.encode(), message.encode(), hashlib.sha256).digest()
).decode()
```

```php
echo base64_encode(hash_hmac('sha256', $message, $secret, true));
```

### The rule that breaks integrations

**Every signed value must be byte-identical to the value posted in the form.** eSewa recomputes the HMAC from the fields it receives; any difference produces `Invalid signature` with no hint as to which field.

Concretely:

- Sign the same string you post. Build the payload object once, derive the message from that object, don't format the number twice.
- `100` and `100.0` and `100.00` are three different signatures. Pick one representation and use it in both places.
- Never let locale formatting near the amount. `Intl.NumberFormat`, `toLocaleString()`, Python's `{:,}`, and most template helpers will produce `1,000` — which both breaks the signature and is rejected as a number.
- `total_amount` must equal `amount + tax_amount + product_service_charge + product_delivery_charge`. eSewa validates this independently of the signature.

Use `scripts/esewa_signature.py sign` to produce the expected value and diff it against what your code generates.

## Initiating a payment

The client's browser must issue a real `POST` (form submit) to the checkout URL. This is not a JSON API and cannot be called with `fetch` — the response is an HTML page the user must see. The standard pattern is: your server returns the signed field set, the client builds a hidden form and submits it.

```html
<form action="https://rc-epay.esewa.com.np/api/epay/main/v2/form" method="POST">
  <input type="hidden" name="amount" value="100">
  <input type="hidden" name="tax_amount" value="0">
  <input type="hidden" name="total_amount" value="100">
  <input type="hidden" name="transaction_uuid" value="240610-162413">
  <input type="hidden" name="product_code" value="EPAYTEST">
  <input type="hidden" name="product_service_charge" value="0">
  <input type="hidden" name="product_delivery_charge" value="0">
  <input type="hidden" name="success_url" value="https://yoursite.com/api/payment/esewa/callback">
  <input type="hidden" name="failure_url" value="https://yoursite.com/api/payment/esewa/failed">
  <input type="hidden" name="signed_field_names" value="total_amount,transaction_uuid,product_code">
  <input type="hidden" name="signature" value="...">
  <button type="submit">Pay with eSewa</button>
</form>
```

All fields are required. Unused charges must be `0`, not empty and not omitted.

`transaction_uuid` must be unique per attempt and may contain **only alphanumerics and hyphens**. Colons, underscores, slashes and spaces are rejected. A UUIDv4 is fine; an ISO-8601 timestamp is not.

Session timeout at eSewa is 5 minutes.

## The success callback

eSewa redirects the browser to `success_url` with a single query parameter `data`, containing a **base64-encoded JSON** body:

```
https://yoursite.com/api/payment/esewa/callback?data=eyJ0cmFuc2FjdGlvbl9jb2RlIjoi...
```

Decoded:

```json
{
  "transaction_code": "000AWEO",
  "status": "COMPLETE",
  "total_amount": "1000.0",
  "transaction_uuid": "250610-162413",
  "product_code": "EPAYTEST",
  "signed_field_names": "transaction_code,status,total_amount,transaction_uuid,product_code,signed_field_names",
  "signature": "62GcfZTmVkzhtUeh+QJ1AqiJrjoWWGof3U+eTPTZ7fA="
}
```

`failure_url` receives failures **and pending transactions**. Treat it as "not confirmed yet", not "failed forever" — status-check before writing any terminal state.

## Verifying the response signature

The response carries its own `signed_field_names`. Rebuild the message by reading that list and pulling each named field **from the response object in that order**, then recompute the HMAC with your secret and compare.

```
transaction_code=000AWEO,status=COMPLETE,total_amount=1000.0,transaction_uuid=250610-162413,product_code=EPAYTEST,signed_field_names=transaction_code,status,total_amount,transaction_uuid,product_code,signed_field_names
```

Two things people get wrong:

- The last field is `signed_field_names` itself, and its value contains commas. That is correct and expected — do not escape or strip them.
- `total_amount` in the response may arrive as `"1,000.0"` **with a thousands separator**. Sign it exactly as received. Strip the comma only when converting to a number for your amount comparison, never before hashing.

Compare signatures with a constant-time comparison (`hmac.compare_digest`, `crypto.timingSafeEqual`).

Signature verification proves the payload is authentic. It does **not** replace the status check — a valid old payload can be replayed. Do both, plus the uniqueness constraint on `transaction_uuid`.

## Status check API

`GET` with three query parameters. No authentication header; the merchant code identifies you.

```
GET https://rc.esewa.com.np/api/epay/transaction/status/?product_code=EPAYTEST&total_amount=100&transaction_uuid=240508-101430
```

`total_amount` must match what was originally submitted.

```json
{
  "product_code": "EPAYTEST",
  "transaction_uuid": "240508-101430",
  "total_amount": 100.0,
  "status": "COMPLETE",
  "ref_id": "0007G36"
}
```

| Status | Meaning | Action |
|---|---|---|
| `COMPLETE` | Paid | Fulfil |
| `PENDING` | Initiated, not finished | Hold, re-check later |
| `AMBIGUOUS` | Stuck mid-flight | Hold, do not fulfil, contact eSewa |
| `NOT_FOUND` | Session expired / never completed | Safe to abandon |
| `CANCELED` | Cancelled or reversed by eSewa | Do not fulfil |
| `FULL_REFUND` / `PARTIAL_REFUND` | Refunded | Reverse fulfilment |

`{"code": 0, "error_message": "Service is currently unavailable"}` means eSewa is down — retry with backoff, don't mark the payment failed.

Only `COMPLETE` releases goods.

## Intent payment (mobile)

The current recommended mobile approach; the old Android/iOS/Flutter ePay SDKs are deprecated. Your server books a payment, gets a deeplink, and the user authorises inside the installed eSewa app with their MPIN.

Signature message for Intent is a **different field set and order**:

```
product_code=INTENT,amount=100,transaction_uuid=txn-20251220-001
```

Sandbox access key: `LB0REg8HUSw3MTYrI1s6JTE8Kyc6JyAqJiA3MQ==` (production key issued by eSewa).

**Book** — `POST /api/client/intent/payment/book`

```json
{
  "product_code": "INTENT",
  "amount": 100,
  "transaction_uuid": "txn-20251220-001",
  "signed_field_names": "product_code,amount,transaction_uuid",
  "signature": "...",
  "callback_url": "https://yoursite.com/api/payment/esewa/intent-callback",
  "redirect_url": "https://yoursite.com/payment/return",
  "properties": { "customer_id": "CUST12345", "remarks": "Order 1042" }
}
```

Response `IP-201` returns `data.booking_id`, `data.deeplink` (open this to launch the eSewa app) and `data.correlation_id` (store it — the status API needs it).

**Status** — `POST /api/client/intent/payment/status` with `booking_id`, `product_code`, `correlation_id`, signed over `booking_id,product_code,correlation_id`. Statuses: `BOOKED`, `SUCCESS`, `PENDING`, `FAILED`, `CANCELED`, `REVERTED`. Only `SUCCESS` fulfils.

**Cancel** — `POST /api/client/intent/payment/cancel` with `booking_id`, `product_code`, signed over `booking_id,product_code`. Only works while the booking is still cancellable.

**Callback** — unlike the web flow, Intent does POST a server-to-server callback to `callback_url`, signed over `product_code,amount,reference_code,correlation_id,status`. Verify that signature the same way. Still treat it as a trigger to call the status API, not as final proof.

**Browser dual-flow.** eSewa's own guidance for sites serving both desktop and mobile is to detect the environment and pick a flow:

```javascript
const isMobileUA = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
const isTouchDevice = navigator.maxTouchPoints > 0;
const isSmallScreen = window.innerWidth <= 768;
const useIntent = isMobileUA && isTouchDevice && isSmallScreen;
```

Fall back to the ePay web form when the deeplink doesn't resolve — not every mobile visitor has the app installed.

## Request field reference

| Field | Notes |
|---|---|
| `amount` | Base product price, in **rupees** |
| `tax_amount` | Tax on the product; `0` if none |
| `product_service_charge` | Merchant service charge; `0` if none |
| `product_delivery_charge` | Merchant delivery charge; `0` if none |
| `total_amount` | Must equal the sum of the four above |
| `product_code` | Merchant code (`EPAYTEST` in sandbox) |
| `transaction_uuid` | Unique per attempt; alphanumerics and hyphens only |
| `success_url` | Redirect after success; receives `?data=<base64>` |
| `failure_url` | Redirect after failure **or pending** |
| `signed_field_names` | Ordered list of signed fields; standard value is `total_amount,transaction_uuid,product_code` |
| `signature` | Base64 HMAC-SHA256 over the derived message |
