# Troubleshooting

Symptom → cause → fix. These are the failures these two gateways actually produce; both tend to report them vaguely, so work down the list rather than guessing.

## eSewa

### `Invalid signature` / generic error page after submitting the form

By far the most common eSewa problem, and the message never tells you which field is at fault. Check in this order:

1. **Signed string ≠ posted values.** Every signed value must be byte-identical to the posted one. Log both the message you hashed and the exact form payload, and diff them character by character.
2. **Number formatting.** `1000` vs `1,000` vs `1000.0` vs `1000.00` are four different signatures. A `toLocaleString()`, `Intl.NumberFormat`, `{:,}`, or a template helper anywhere between computing and rendering the amount will break it. Serialise the amount once, to a string, and reuse that string.
3. **Field order.** The message must follow `signed_field_names` exactly: `total_amount`, then `transaction_uuid`, then `product_code`. Alphabetical or object-insertion order is not it.
4. **Whitespace.** No spaces around `=` or `,`. Watch for a trailing newline if the message came from a file or heredoc.
5. **Secret key mangled.** `8gBm/:&EnhH.1/q` contains `&` and `:`. In a `.env` file without quotes, in a shell export, or after URL-encoding, it can be truncated at the `&`. Print its length — it should be 15 characters.
6. **`total_amount` arithmetic.** Must equal `amount + tax_amount + product_service_charge + product_delivery_charge`, validated separately from the signature.
7. **Wrong environment.** Sandbox secret against the production form URL fails. `EPAYTEST` only works on `rc-epay`.

Settle it with `python scripts/esewa_signature.py sign --total-amount 100 --uuid ORDER-1 --product-code EPAYTEST` and compare to your code's output.

> **Do not validate against the first worked example in eSewa's docs.** The docs give `4Ov7pCI1zIOdwtV2BRMUNjz1upIlT/COTxfLhWvVurE=` for `total_amount=100,transaction_uuid=11-201-13,product_code=EPAYTEST`. That value **cannot be reproduced** from the published UAT secret, and appears to be stale. Their *second* example — the one attached to the sample HTML form, `total_amount=110,transaction_uuid=241028` → `i94zsd3oXF6ZsSr/kGqT4sSzYQzjj1W/waxjWyRwaME=` — verifies exactly and is the vector to test against. `scripts/esewa_signature.py selftest` checks it for you. A correct implementation measured against the stale example looks broken, and people have rewritten working code because of it.

### `transaction_uuid` rejected / form won't submit

Only alphanumerics and hyphens are allowed. Colons (ISO timestamps), underscores, slashes, dots and spaces all fail. `new Date().toISOString()` produces `2026-08-17T10:30:00.000Z` — invalid. Use `${Date.now()}-${randomAlphanumeric}`.

### Callback arrives but `data` is missing or won't decode

- The user hit `failure_url`, which does not receive `data`. Handle both routes.
- Base64 in a query string can arrive with `+` decoded as a space. URL-decode before base64-decoding, and restore `+` if your framework has already mangled it.
- Some frameworks strip trailing `=` padding. Re-pad to a multiple of 4 before decoding.

### Response signature doesn't match

- The message must be built from the response's **own** `signed_field_names` list, in that order — not the request's list.
- The final field is `signed_field_names` itself and its value contains commas. Include it verbatim; don't escape them.
- `total_amount` may come back as `"1,000.0"` with a separator. Hash it exactly as received; strip the comma only when parsing to a number for comparison.

### Status check 404s, hangs, or returns HTML

Three sandbox hosts are in circulation (`rc.esewa.com.np`, `rc-epay.esewa.com.np`, `uat.esewa.com.np`) and they have not all stayed live. Try the alternates. Also confirm `total_amount` in the query exactly matches what was submitted — a mismatch is reported as not-found rather than as a mismatch.

### Payment succeeded but the user landed on the failure page

`failure_url` receives **pending** transactions as well as failures. Status-check before writing anything terminal, and let the reconciler pick it up.

### Everything works locally, nothing works in production

Swap all four values together: form URL, status URL, product code, secret key. A common half-migration leaves `EPAYTEST` against production, which authenticates as nobody.

## Khalti

### `{"detail": "Invalid token.", "status_code": 401}`

Key/host mismatch: sandbox key against `khalti.com`, or production key against `dev.khalti.com`. Both environments name their key `live_secret_key_...`, so the name is no guide — check which dashboard it came from. Also check for a leaked-in newline from `.env` parsing.

### `{"detail": "Authentication credentials were not provided.", "status_code": 401}`

Missing the `Key ` prefix. The header value is `Key <secret>`, not the bare secret and not `Bearer`.

### `"Amount should be greater than Rs. 10, that is 1000 paisa."`

You sent rupees. Khalti takes integer paisa: Rs 100 → `10000`. (eSewa takes rupees — this is the most common bug when both gateways share a code path.)

### `"Amount must be less than 200."`

Account-level cap on sandbox and on pre-KYC live accounts. Not fixable in code — the merchant completes KYC and asks Khalti support to lift it.

### `"Amount Breakdown mismatch."`

`amount_breakdown[].amount` values must sum to `amount` exactly, in paisa. Rounding each line item independently is the usual culprit; compute the largest line as the remainder so the total always reconciles.

### `"Fee not found."`

Merchant fee configuration is incomplete. In sandbox set a fee between Rs 10 and Rs 200; on live keys contact merchant support.

### CORS error calling initiate or lookup

Both are server-side APIs. There's no browser-callable variant, and calling them from the client would expose the secret key. Route through your own backend.

### `Refused to display ... in a frame` / `frame-ancestors`

You're trying to iframe Khalti. Redirect to `payment_url` instead. If embedding is unavoidable, allow it via CSP: `Content-Security-Policy: frame-ancestors 'self' khalti.com *.khalti.com`.

### Callback 405s after a successful payment

`return_url` must accept **GET**. A POST-only API route will reject Khalti's redirect and strand a user who has already paid.

### Lookup throws on cancelled or expired payments

`Expired` and `User canceled` return **HTTP 400** with a valid JSON body. HTTP clients configured to throw on non-2xx (axios default, `raise_for_status()`) turn a routine cancellation into a 500. Parse the body before deciding.

### Lookup returns `Pending` and stays there

Do not fulfil and do not fail. Keep re-checking on a backoff; if it persists, Khalti's guidance is to hold the transaction and contact them.

### SDK never fires its return callback

The `return_url` passed to `initiate` must exactly match the one the SDK is configured with, including scheme, trailing slash and query string.

## Both

### Order fulfilled twice for one payment

Missing idempotency. Add a `UNIQUE` constraint on `esewa_transaction_uuid` and `khalti_pidx`, and fulfil with a conditional update (`WHERE status <> 'COMPLETED'`), treating zero affected rows as already-handled. Users double-click, browsers retry redirects, and callbacks get replayed.

### Users report paying but no record exists

Callback never ran — closed tab, dropped connection, backgrounded app. This is normal and unavoidable, which is why the reconciler is not optional: sweep `INITIATED` rows older than ~10 minutes and re-check each one against status-check / lookup.

### Amount mismatch between order and gateway

Almost always a unit error (paisa vs rupees) or a client-supplied amount. Compare in the smallest unit as integers, and derive the amount from your own database rather than the request body.

### Secret key visible in the browser

Grep the built bundle for the key. If it's there, the env var is prefixed `NEXT_PUBLIC_`, `VITE_`, `REACT_APP_`, `PUBLIC_` or similar — these are inlined at build time by design. Move the call server-side, rename the variable, and **rotate the key from the merchant dashboard**, since anyone who loaded the site already has it.

### Local development can't receive callbacks

Khalti validates `return_url` and `website_url` as real URLs and its servers must be able to reach them. Use a tunnel (`ngrok`, `cloudflared`) and set the base URL from an env var. eSewa's redirect is browser-driven and tolerates `localhost`, but the eSewa Intent `callback_url` is server-to-server and needs a public URL too.
