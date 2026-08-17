# Khalti ePayment v2 (KPG-2) — Reference

Source: https://docs.khalti.com/khalti-epayment/ and https://docs.khalti.com/getting-started/

Contents: [Endpoints](#endpoints) · [Credentials](#credentials--keys) · [Initiate](#initiating-a-payment) · [Callback](#the-return_url-callback) · [Lookup](#payment-verification-lookup) · [Amount rules](#amount-rules) · [Errors](#error-responses) · [Refunds](#refunds)

---

## Endpoints

| Purpose | Sandbox | Production |
|---|---|---|
| API base | `https://dev.khalti.com/api/v2/` | `https://khalti.com/api/v2/` |
| Initiate | `POST {base}epayment/initiate/` | same path |
| Lookup (verify) | `POST {base}epayment/lookup/` | same path |
| Hosted checkout | `https://test-pay.khalti.com/` | `https://pay.khalti.com/` |
| Merchant dashboard | `https://test-admin.khalti.com` | `https://admin.khalti.com` |

You never build the checkout URL yourself — `initiate` returns `payment_url` and you redirect to exactly that.

> Community code frequently uses `https://a.khalti.com/api/v2/...`. That is a legacy production host, not the sandbox. Pointing it at sandbox keys yields `Invalid token`. Use `dev.khalti.com` for sandbox and `khalti.com` for production.

## Credentials & keys

Two keys per environment, both from the merchant dashboard:

- **Secret key** (`live_secret_key_...`) — server-side only. Used as `Authorization: Key <secret>` for initiate and lookup. Never ships to a browser or an app binary.
- **Public key** — safe to embed; only used to configure the Android/Flutter/iOS SDKs.

Confusingly, the sandbox key is also named `live_secret_key_...`. Sandbox keys come from `test-admin.khalti.com`, production keys from `admin.khalti.com`. The key, not the name, determines the environment — and it must match the host you're calling.

**Sandbox test credentials**

- Khalti IDs: `9800000000` … `9800000005`
- MPIN: `1111` · OTP: `987654` · merchant signup login OTP: `987654`
- E-banking and card payments are disabled in sandbox; wallet only.

Auth header format — the prefix is mandatory and case-insensitive in practice:

```
Authorization: Key live_secret_key_68791341fdd94846a146f0457ff7b455
Content-Type: application/json
```

Omitting `Key ` returns `Authentication credentials were not provided.` rather than an obviously key-shaped error.

## Initiating a payment

`POST /epayment/initiate/`, server-side, JSON.

```json
{
  "return_url": "https://yoursite.com/api/payment/khalti/callback",
  "website_url": "https://yoursite.com/",
  "amount": 1300,
  "purchase_order_id": "ORDER-1042",
  "purchase_order_name": "Pro subscription",
  "customer_info": {
    "name": "Khalti Bahadur",
    "email": "customer@example.com",
    "phone": "9800000123"
  },
  "amount_breakdown": [
    { "label": "Mark Price", "amount": 1000 },
    { "label": "VAT", "amount": 300 }
  ],
  "product_details": [
    { "identity": "sku-1", "name": "Pro subscription", "total_price": 1300, "quantity": 1, "unit_price": 1300 }
  ],
  "merchant_order_ref": "internal-uuid-here"
}
```

| Field | Required | Notes |
|---|---|---|
| `return_url` | yes | Must be a valid absolute URL and must accept **GET** |
| `website_url` | yes | Must be a valid absolute URL |
| `amount` | yes | **Integer paisa**, excluding service charge |
| `purchase_order_id` | yes | Your unique reference for the order |
| `purchase_order_name` | yes | Shown to the user |
| `customer_info` | no | `name`, `email`, `phone` |
| `amount_breakdown` | no | Line items; the amounts **must sum exactly to `amount`** or initiate fails |
| `product_details` | no | Unlimited entries |
| `merchant_*` | no | Any field prefixed `merchant_` is echoed back in the lookup/SDK response — a clean way to carry your own correlation ID |

Success:

```json
{
  "pidx": "bZQLD9wRVWo4CdESSfuSsB",
  "payment_url": "https://test-pay.khalti.com/?pidx=bZQLD9wRVWo4CdESSfuSsB",
  "expires_at": "2023-05-25T16:26:16.471649+05:45",
  "expires_in": 1800
}
```

Store `pidx` against the order immediately, before redirecting. It is the only handle you have on the transaction, and if the user closes the tab it is the only way to find out what happened.

Redirect the browser to `payment_url`. Links expire in 60 minutes in production.

## The `return_url` callback

Khalti redirects the browser back with **GET** query parameters:

```
https://yoursite.com/api/payment/khalti/callback
  ?pidx=bZQLD9wRVWo4CdESSfuSsB
  &transaction_id=4H7AhoXDJWg5WjrcPT9ixW
  &tidx=4H7AhoXDJWg5WjrcPT9ixW
  &amount=1000
  &total_amount=1000
  &status=Completed
  &mobile=98XXXXX904
  &purchase_order_id=ORDER-1042
  &purchase_order_name=test
```

Cancellations arrive at the same URL with `status=User canceled` and empty `transaction_id`/`tidx`/`mobile`.

**These parameters are unsigned.** There is no HMAC, no shared secret, nothing to verify them against — anyone can construct this URL. Their only legitimate use is to tell you *which* `pidx` to look up. Take `pidx`, ignore everything else, call lookup.

Your `return_url` must handle GET. If it's a POST-only API route, Khalti's redirect will 405 and the user lands on an error page after paying successfully.

## Payment verification (lookup)

`POST /epayment/lookup/` with the same `Authorization: Key ...` header.

```json
{ "pidx": "HT6o6PEZRWFJ5ygavzHWd5" }
```

```json
{
  "pidx": "HT6o6PEZRWFJ5ygavzHWd5",
  "total_amount": 1000,
  "status": "Completed",
  "transaction_id": "GFq9PFS7b2iYvL8Lir9oXe",
  "fee": 0,
  "refunded": false
}
```

| `status` | HTTP | Action |
|---|---|---|
| `Completed` | 200 | Fulfil — the only success state |
| `Pending` | 200 | Hold. Do not fulfil, do not fail. Re-check; escalate to Khalti if it sticks |
| `Initiated` | 200 | User hasn't finished; keep waiting |
| `Refunded` | 200 | Reverse fulfilment |
| `Partially Refunded` | 200 | Partial reversal |
| `Expired` | 400 | Link timed out; safe to abandon |
| `User canceled` | 400 | Abandoned by user |

Note `Expired` and `User canceled` come back as **HTTP 400**, so a client that throws on non-2xx will treat a normal cancellation as an infrastructure error. Parse the body on 400 before deciding.

Checks to perform on every lookup, in this order:

1. `status === "Completed"` (exact string, capital C)
2. `total_amount` (paisa) equals your stored order amount converted to paisa
3. `purchase_order_id` — if present — matches the order you're about to fulfil
4. This `pidx` has not already been consumed by another payment row
5. `refunded === false`

Khalti's docs are explicit that if you release goods without checking lookup, any resulting loss is yours.

## Amount rules

- **Paisa, integer.** Rs 100 → `10000`. Sending `100` means one rupee and trips the minimum.
- **Minimum Rs 10** (`1000` paisa). Below that: `"Amount should be greater than Rs. 10, that is 1000 paisa."`
- **Rs 200 ceiling** on sandbox and on live accounts that haven't completed KYC/contract. `"Amount must be less than 200."` is an account-status message, not a bug in your code — the merchant must finish onboarding and contact Khalti to lift it.
- Convert with `Math.round(rupees * 100)` / `round(rupees * 100)`. Never `parseInt` a float string; `parseInt("10.5" * 100)` and float drift both produce off-by-one paisa that fail the amount check at lookup.

## Error responses

Validation errors carry `error_key: "validation_error"` and a field-keyed message array:

```json
{ "return_url": ["This field may not be blank."], "error_key": "validation_error" }
```

Others:

| Response | Cause |
|---|---|
| `{"detail": "Invalid token.", "status_code": 401}` | Wrong key, or sandbox key against production host (or vice versa) |
| `{"detail": "Authentication credentials were not provided.", "status_code": 401}` | Missing `Key ` prefix in the Authorization header |
| `{"detail": "Not found.", "error_key": "validation_error"}` | Unknown `pidx` at lookup |
| `"Amount Breakdown mismatch."` | `amount_breakdown` amounts don't sum to `amount` |
| `"Fee not found."` | Merchant fee configuration incomplete — set fee between Rs 10 and Rs 200, or contact support on live keys |

**CORS errors** mean you're calling initiate or lookup from the browser. Both are server-side APIs; there is no browser-callable variant, and calling them client-side would expose your secret key anyway.

**`X-Frame-Options` / `frame-ancestors` errors** appear if you try to iframe Khalti. Redirect instead. If you must embed, allow `khalti.com` via CSP `frame-ancestors 'self' khalti.com *.khalti.com`.

## Refunds

No public refund API for the standard merchant flow — refunds are issued from the merchant dashboard. Reflect them in your system by re-running lookup (`refunded: true`, or status `Refunded` / `Partially Refunded`) during reconciliation, so a dashboard refund doesn't leave a user with access they no longer paid for.

## Going live

1. Complete a successful sandbox transaction.
2. Register at `admin.khalti.com` and swap in production keys and the `khalti.com` host.
3. Complete KYC and contact Khalti merchant support to lift the Rs 200 per-transaction cap — until then live payments above Rs 200 are rejected.
