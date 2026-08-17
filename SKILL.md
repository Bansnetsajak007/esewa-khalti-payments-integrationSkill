---
name: esewa-khalti-payments
description: Integrate eSewa and/or Khalti payments into any web or mobile application — HMAC signature generation, checkout redirect, server-side verification, and idempotent order fulfilment. Use this skill whenever the user mentions eSewa, Khalti, ePay, ePayment, KPG, `pidx`, `EPAYTEST`, `transaction_uuid`, "Nepali payment gateway", NPR checkout, or wants to accept online payments in an app serving Nepal — even if they don't name a gateway, and even for narrower asks like "why is my eSewa signature invalid", "my Khalti callback says Completed but the order didn't update", "add a Pay button", sandbox vs production URLs, test credentials, refunds, or payment reconciliation. Prefer this skill over writing payment code from memory, because both gateways have undocumented quirks that silently produce insecure or broken integrations.
license: MIT
---

# eSewa & Khalti Payment Integration

Both gateways are **redirect-based hosted checkouts**. Neither one gives you a card form to embed, and neither one sends a reliable server-to-server webhook for the web flow. That single fact shapes the whole design: the browser leaves your app, comes back with query parameters you cannot trust, and it is your server's job to independently ask the gateway what actually happened.

Almost every broken integration in the wild fails at that last step. Get it right and the rest is plumbing.

## The shape of a correct integration

```
1. Client asks to pay for order X          → server only receives an order ID, never a price
2. Server loads order X, reads amount from its own DB
3. Server creates/updates a Payment row (status=INITIATED) with a unique reference
4. Server signs (eSewa) or calls initiate (Khalti) and hands the client a redirect target
5. Client redirects to the gateway; user pays
6. Gateway redirects the browser back to your return/success URL with parameters
7. Server IGNORES those parameters as proof and calls the gateway's verify API
8. Server checks: status, amount matches order, reference not already consumed
9. Server fulfils the order inside an idempotent/atomic update
10. A scheduled reconciler sweeps anything still INITIATED after N minutes
```

Steps 7–10 are where the money is. Steps 4–6 are where the fiddly gateway-specific details are.

## Before writing any code

Establish these. Ask the user only for what you cannot determine by reading their project:

- **Which gateway(s)** — eSewa, Khalti, or both behind one interface. If they say "Nepali payment", assume both and build a common `PaymentProvider` seam.
- **Platform** — server-rendered web, SPA + API, React Native / Flutter / native mobile. This decides the flow (see table below).
- **Backend language and framework**, and whether there's an existing orders/payments table.
- **Public base URL** for callbacks. `localhost` works for eSewa's redirect but Khalti validates `return_url` and `website_url` as real URLs; a tunnel (ngrok/cloudflared) is usually needed for Khalti in local dev.

Default to **sandbox credentials** and make the environment a single switchable config value. Never hardcode a URL at a call site.

## Choosing the flow

| Situation | eSewa | Khalti |
|---|---|---|
| Web (any framework) | ePay v2 — server-signed auto-submitting HTML form POST | ePayment v2 — server `initiate` → redirect to `payment_url` |
| Mobile app (native/Flutter) | Intent deeplink into the eSewa app (`Epay` mobile SDKs are deprecated) | Official Android / Flutter / iOS checkout SDKs, fed a server-generated `pidx` |
| React Native / hybrid, no SDK | WebView the ePay form | WebView the `payment_url`, intercept the `return_url` navigation |
| Mobile web browser | Intent deeplink if the eSewa app is installed, else ePay web | Same `payment_url` works |

In all mobile cases the payment is still **initiated and verified on your server**. The SDK only renders UI. Never put a secret key in an app binary.

## The four non-negotiables

These are not style preferences. Each one corresponds to a live exploit that has been used against Nepali merchants.

**1. Secrets stay server-side.** The most widely copied eSewa/Khalti tutorial in circulation stores keys as `NEXT_PUBLIC_ESEWA_SECRET_KEY` and `NEXT_PUBLIC_KHALTI_SECRET_KEY`. Anything prefixed `NEXT_PUBLIC_` (or `VITE_`, or `REACT_APP_`) is **inlined into the JavaScript bundle** and readable by every visitor. With eSewa's secret an attacker signs their own amounts; with Khalti's secret key they call your merchant API directly. If you find these prefixes on a secret while editing an existing project, fix it and tell the user why — and have them rotate the key, since anyone who loaded the site already has it. Khalti's *public* key is genuinely public and only used by the mobile SDKs.

Prefer a mechanical guard over a convention where the framework offers one, so the mistake becomes a build error rather than a code-review miss: `import "server-only"` at the top of the config module in Next.js, `.server.ts` naming in SvelteKit/Remix, or keeping gateway config in a server-only package in a monorepo.

**2. The amount comes from your database, never from the request body.** If the client can send `amount`, the client can send `1`. Take an order/cart ID, look up the price server-side, and sign that.

**3. The redirect callback is a hint, not evidence.** A user can type `?status=Completed&...` into their address bar. Confirm every payment with eSewa's status-check API or Khalti's lookup API before releasing anything, and confirm the returned amount equals the order amount.

**4. Fulfilment is idempotent and single-shot.** Put a `UNIQUE` constraint on `esewa_transaction_uuid` and on `khalti_pidx`. Fulfil with a conditional update — `UPDATE ... WHERE id = ? AND status <> 'COMPLETED'` — and treat "0 rows affected" as "someone else already handled this." Users double-click, refresh callbacks, and replay old success URLs; without this a single payment grants the product twice.

## Workflow

Work in this order. Verification is not a follow-up ticket — an integration that redirects to the gateway but trusts the callback is worse than no integration, because it looks finished.

1. **Read the relevant reference file(s)** — `references/esewa.md`, `references/khalti.md`, or `references/mobile.md`. They carry the exact field names, signature message formats, status enums, and endpoint tables. Don't reconstruct these from memory; the field ordering in eSewa's signature and the paisa/rupee split between the two gateways are easy to get subtly wrong and fail only at runtime.
2. **Add config and env vars** — copy the shape in `assets/env.example`. One `ESEWA_ENV`/`KHALTI_ENV` switch selecting a URL set, never scattered literals.
3. **Add or extend the payments table** with: provider, order FK, expected amount, status, `esewa_transaction_uuid UNIQUE NULL`, `khalti_pidx UNIQUE NULL`, provider reference, timestamps.
4. **Port the provider module** from `assets/typescript/` or `assets/python/` into the project's own conventions. These are dependency-free reference implementations of signing, initiating, and verifying — adapt naming and error handling to match the surrounding codebase rather than pasting them verbatim.
5. **Wire the two routes**: initiate (POST, authenticated, takes an order ID) and callback (GET, does verification + fulfilment). `references/integration-patterns.md` has both, plus the atomic fulfilment guard that prevents double-granting.
6. **Add the reconciler** — a job that re-checks anything `INITIATED` older than ~10 minutes. See "Pending and abandoned payments" below and the worked version in `references/integration-patterns.md`.
7. **Test against sandbox** with the credentials in the reference files, then walk the checklist at the end of this file.

## Pending and abandoned payments

Neither gateway guarantees your callback runs. The user closes the tab mid-payment, loses signal on the redirect, or the browser drops the request — but the money moved. eSewa additionally sends **both failures and pending transactions to `failure_url`**, so a naive handler marks a payment that is still settling as permanently failed.

So: never write a terminal `FAILED` from a callback alone, and always run the reconciler. It is ~30 lines and it is the difference between a demo and something you can charge people with. eSewa's status check tolerates being called repeatedly; Khalti's lookup is the same API you already use for verification.

## Reference files

Read the ones relevant to the task rather than all of them.

| File | Contents |
|---|---|
| `references/esewa.md` | ePay v2: form fields, HMAC-SHA256 message construction, base64 callback decoding, response signature verification, status-check endpoints and status enum, sandbox credentials, Intent (deeplink) API |
| `references/khalti.md` | ePayment v2 (KPG-2): initiate payload, `pidx` lifecycle, callback params, lookup API, status enum, amount limits, sandbox credentials, refunds |
| `references/mobile.md` | Khalti Android/Flutter/iOS SDK setup, eSewa Intent deeplink flow, React Native WebView pattern, deep-link return handling |
| `references/integration-patterns.md` | End-to-end wiring: table schema, initiate and callback routes, idempotent fulfilment, the reconciler, and security tests worth writing |
| `references/troubleshooting.md` | Symptom → cause → fix table for the errors these gateways actually produce |
| `scripts/esewa_signature.py` | CLI to generate an eSewa signature, verify a callback signature, and decode the base64 response payload. Use it to settle "is my signature wrong or is my form wrong" without guessing |
| `assets/typescript/`, `assets/python/` | Framework-agnostic provider modules to adapt |
| `examples/nextjs-app-router/` | A complete, type-checked worked example (routes, config, fulfilment, client button, Prisma schema). Useful as a shape to translate even when the target stack is something else |
| `assets/env.example` | Environment variable template for both gateways, both environments |

## Things that will bite you

Full list with fixes in `references/troubleshooting.md`. The four most common:

- **eSewa signature mismatch** — the signed string must be `total_amount=X,transaction_uuid=Y,product_code=Z` with no spaces, in exactly that order, and each value must be **byte-identical to what the form posts**. `100` signed against `100.00` posted fails. Locale number formatting that inserts a thousands separator (`1,000`) is the classic silent breaker.
- **`transaction_uuid` rejected** — alphanumeric and hyphen only. ISO timestamps (colons) and underscores fail. `Date.now() + '-' + randomId` is safe.
- **Khalti "Amount should be greater than Rs. 10"** — Khalti takes **paisa as an integer**. Rs 100 is `10000`, not `100`. eSewa takes **rupees**. Mixing these up is the single most common cross-gateway bug.
- **Khalti "Amount must be less than 200"** — sandbox and pre-KYC live accounts cap transactions at Rs 200. Not a code bug.

## Definition of done

Before telling the user it works, confirm:

- [ ] A sandbox payment completes end to end and the order is marked paid
- [ ] Tampering with the callback URL (`?status=Completed`, altered amount) does **not** fulfil the order
- [ ] Replaying a valid success URL a second time does not fulfil twice
- [ ] Secrets appear only in server-side env vars — grep the client bundle for the secret to prove it
- [ ] Cancelling at the gateway leaves the order unpaid and recoverable, not hard-failed
- [ ] A thrown error from the verification call leaves the payment `INITIATED`, not `FAILED`
- [ ] Switching env config from sandbox to production changes every URL and key with no code edits

Tell the user which of these you verified and which need their sandbox credentials to check. Both gateways require a merchant account and a manual go-live/KYC step before real money moves — flag that as a prerequisite rather than letting them discover it at launch.
