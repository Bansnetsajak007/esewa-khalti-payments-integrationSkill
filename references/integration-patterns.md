# Integration Patterns — schema, routes, reconciler

Concrete shape of the pieces `SKILL.md` describes. Pseudocode leaning on TypeScript; translate to the host stack. The structure matters more than the syntax.

## Data model

```sql
CREATE TABLE payments (
  id                      TEXT PRIMARY KEY,
  order_id                TEXT NOT NULL REFERENCES orders(id),
  provider                TEXT NOT NULL,          -- 'esewa' | 'khalti'
  expected_amount_paisa   BIGINT NOT NULL,        -- authoritative amount, in the smallest unit
  status                  TEXT NOT NULL DEFAULT 'INITIATED',
                          -- INITIATED | COMPLETED | FAILED | REFUNDED
  esewa_transaction_uuid  TEXT UNIQUE,            -- UNIQUE is the replay defence
  khalti_pidx             TEXT UNIQUE,
  provider_ref            TEXT,                   -- ref_id / transaction_id, for support
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  verified_at             TIMESTAMPTZ
);

CREATE INDEX idx_payments_pending ON payments (status, created_at) WHERE status = 'INITIATED';
```

Three deliberate choices:

- **`expected_amount_paisa` is stored at initiation.** It's what you compare the gateway's number against. Reading the order's current price at verification time means a price change mid-checkout silently rejects a valid payment — or accepts an underpayment.
- **`UNIQUE` on the provider references.** This is the database enforcing single-use. Application checks race; a unique index does not.
- **Money as integer paisa everywhere.** Never `FLOAT` for money. eSewa quotes rupees and Khalti quotes paisa, so pick one internal unit and convert only at the gateway boundary.

## Route 1 — initiate

```ts
// POST /api/payments/initiate   { orderId, provider }
// Authenticated. Note what is absent from the request body: any amount.
async function initiate(req) {
  const { orderId, provider } = req.body;

  const order = await db.orders.findOne({ id: orderId, userId: req.user.id });
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (order.status === "PAID") return res.status(409).json({ error: "Already paid" });

  const amountPaisa = order.totalPaisa;              // from the DB, never the client
  const paymentId = newId();

  if (provider === "esewa") {
    const transactionUuid = generateTransactionUuid(`ORD${order.number}`);
    await db.payments.insert({
      id: paymentId, order_id: order.id, provider: "esewa",
      expected_amount_paisa: amountPaisa,
      esewa_transaction_uuid: transactionUuid, status: "INITIATED",
    });

    const { formUrl, fields } = buildEsewaCheckout(esewaConfig, {
      amountPaisa, transactionUuid,
      successUrl: `${BASE_URL}/api/payments/esewa/callback`,
      failureUrl: `${BASE_URL}/api/payments/esewa/callback`,  // same handler; status decides
    });
    // The browser must POST these as a form. Returning them for the client to
    // submit is the standard approach; server-rendered apps can emit an
    // auto-submitting form directly.
    return res.json({ type: "form_post", formUrl, fields });
  }

  if (provider === "khalti") {
    // Insert first so the row exists even if the process dies right after initiate.
    await db.payments.insert({
      id: paymentId, order_id: order.id, provider: "khalti",
      expected_amount_paisa: amountPaisa, status: "INITIATED",
    });

    const { pidx, payment_url } = await initiateKhaltiPayment(khaltiConfig, {
      amountPaisa,
      purchaseOrderId: paymentId,
      purchaseOrderName: order.title.slice(0, 100),
      returnUrl: `${BASE_URL}/api/payments/khalti/callback`,
      websiteUrl: BASE_URL,
      customerInfo: { name: req.user.name, email: req.user.email, phone: req.user.phone },
    });

    await db.payments.update({ id: paymentId }, { khalti_pidx: pidx });
    return res.json({ type: "redirect", url: payment_url });
  }
}
```

Sending `purchase_order_id: paymentId` gives you a durable handle: Khalti echoes it back on lookup, so a stray callback can always be traced to a row.

## Route 2 — callback

The same handler serves success and failure. What determines the outcome is the verification call, not which URL the user landed on.

```ts
// GET /api/payments/{provider}/callback   — must accept GET
async function callback(req) {
  const provider = req.params.provider;
  let payment, result;

  if (provider === "esewa") {
    // failure_url arrives without ?data= at all.
    if (!req.query.data) return redirect("/checkout/failed");

    const payload = decodeEsewaCallback(req.query.data);

    // Authenticity: proves eSewa produced this payload.
    if (!verifyEsewaCallback(payload, esewaConfig.secretKey)) {
      log.warn("esewa.signature_invalid", { uuid: payload.transaction_uuid });
      return redirect("/checkout/failed");
    }

    payment = await db.payments.findOne({ esewa_transaction_uuid: payload.transaction_uuid });
    if (!payment) return redirect("/checkout/failed");

    // Already handled -- refresh, back button, or the reconciler got there
    // first. Show success rather than re-verifying; this is what makes the
    // route safe to hit repeatedly.
    if (payment.status === "COMPLETED") {
      return redirect(`/checkout/success?order=${payment.order_id}`);
    }

    // Liveness: proves it happened and wasn't replayed. Both are required.
    // If this THROWS, the gateway is unreachable -- redirect to a "processing"
    // page and leave the row INITIATED. Failing a payment because eSewa had a
    // bad minute is the expensive mistake here.
    const status = await checkEsewaStatus(
      esewaConfig, payload.transaction_uuid, payload.total_amount
    );
    result = evaluateEsewa(status, payment.expected_amount_paisa);
  }

  if (provider === "khalti") {
    // Query params are unsigned and forgeable -- pidx is the only thing taken.
    const pidx = req.query.pidx;
    if (!pidx) return redirect("/checkout/failed");

    payment = await db.payments.findOne({ khalti_pidx: pidx });
    if (!payment) return redirect("/checkout/failed");

    result = evaluateKhalti(await lookupKhaltiPayment(khaltiConfig, pidx),
                            payment.expected_amount_paisa);
  }

  switch (result.outcome) {
    case "paid":
      await fulfil(payment, result);
      return redirect(`/checkout/success?order=${payment.order_id}`);

    case "pending":
      // Deliberately NOT written as FAILED. The reconciler owns this row now.
      return redirect(`/checkout/processing?order=${payment.order_id}`);

    case "mismatch":
      // Amount disagrees with what was initiated -- tampering or a serious bug.
      log.error("payment.amount_mismatch", { paymentId: payment.id, reason: result.reason });
      await db.payments.update({ id: payment.id }, { status: "FAILED" });
      return redirect("/checkout/failed");

    case "failed":
      await db.payments.update(
        { id: payment.id, status: "INITIATED" }, { status: "FAILED" }
      );
      return redirect("/checkout/failed");
  }
}
```

## Idempotent fulfilment

The critical few lines. Users double-click, browsers retry redirects, the reconciler may reach a row at the same moment as a late callback.

```ts
async function fulfil(payment, result) {
  // Conditional update: the DB decides who wins. Whoever flips the row from
  // INITIATED does the work; everyone else sees 0 rows and returns.
  const updated = await db.payments.updateMany(
    { id: payment.id, status: "INITIATED" },
    { status: "COMPLETED", provider_ref: result.providerRef, verified_at: now() }
  );

  if (updated.count === 0) return;   // already handled — not an error

  // Everything with a side effect goes after the guard, ideally in the same
  // transaction: mark the order paid, grant access, send the receipt, ship it.
  await db.orders.update({ id: payment.order_id }, { status: "PAID" });
  await grantAccess(payment.order_id);
  await sendReceipt(payment.order_id);
}
```

Checking `if (payment.status === 'COMPLETED') return;` beforehand is not equivalent — two requests can both read `INITIATED` before either writes. The atomic update is what actually prevents double-fulfilment. (The early return in the callback route above is a UX shortcut, not the safety mechanism; keep both.)

### Three ways a callback ends badly, and they are not the same

Collapsing these into one "error" branch is the most common structural mistake:

| Situation | What it means | What to do |
|---|---|---|
| Verification says not-paid (`Expired`, `User canceled`, `NOT_FOUND`) | The user didn't pay | Mark `FAILED`, show the failure page |
| Verification says `Pending` / `AMBIGUOUS` | Might still become a payment | Leave `INITIATED`, show "processing", let the reconciler decide |
| The verification call itself **throws** | You don't know anything — gateway down, timeout, DNS | Leave `INITIATED`, show "processing", let the reconciler retry |

The last two look like failures to a naive `try/catch` and get written as `FAILED`. That is how a paying customer ends up with a failed order: eSewa had a bad thirty seconds during the status check.

## The reconciler

Neither gateway guarantees your callback runs. Without this job, users pay and get nothing, and you find out from a support ticket.

```ts
// Every ~5 minutes.
async function reconcilePayments() {
  const stale = await db.payments.find({
    status: "INITIATED",
    created_at: { $lt: minutesAgo(10) },   // past both gateways' session windows
  }, { limit: 100 });

  for (const payment of stale) {
    try {
      let result;
      if (payment.provider === "khalti") {
        if (!payment.khalti_pidx) { await markAbandoned(payment); continue; }
        result = evaluateKhalti(
          await lookupKhaltiPayment(khaltiConfig, payment.khalti_pidx),
          payment.expected_amount_paisa
        );
      } else {
        const status = await checkEsewaStatus(
          esewaConfig, payment.esewa_transaction_uuid,
          toRupeeString(payment.expected_amount_paisa)
        );
        result = evaluateEsewa(status, payment.expected_amount_paisa);
      }

      if (result.outcome === "paid") {
        // Same idempotent path as the callback -- never a second code path.
        await fulfil(payment, result);
        log.info("payment.recovered_by_reconciler", { paymentId: payment.id });
      } else if (result.outcome === "failed" && hoursSince(payment.created_at) > 2) {
        await db.payments.updateMany({ id: payment.id, status: "INITIATED" }, { status: "FAILED" });
      }
      // "pending" and "mismatch": leave alone. Pending needs more time;
      // mismatch needs a human.
    } catch (err) {
      // Gateway down or transient. Leave the row; next sweep retries.
      log.warn("reconcile.failed", { paymentId: payment.id, err: String(err) });
    }
  }
}
```

Give up eventually — a row still `INITIATED` after ~24h with a `NOT_FOUND` status was never paid. But be slow about it: marking a real payment failed is far worse than carrying an unresolved row for a day.

## eSewa form submission from a SPA

eSewa needs a real browser form POST, which `fetch` cannot do. Build and submit one:

```ts
function postToEsewa(formUrl: string, fields: Record<string, string>) {
  const form = document.createElement("form");
  form.method = "POST";
  form.action = formUrl;
  for (const [name, value] of Object.entries(fields)) {
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = name;
    input.value = value;          // exactly as the server produced it
    form.appendChild(input);
  }
  document.body.appendChild(form);
  form.submit();
}
```

Do not reformat, round or re-serialise any value on the client. The signature was computed over these exact strings; a stray `Number()` round-trip turning `"100.50"` into `100.5` invalidates it.

Server-rendered apps can skip the JavaScript and emit the form with `<button type="submit">` directly — fewer moving parts and it works without JS.

## Testing the security properties

Worth writing as real tests; each maps to an invariant in `SKILL.md`.

```ts
it("rejects a forged callback", async () => {
  // Khalti's params are unsigned, so this is trivially constructible by anyone.
  await GET("/api/payments/khalti/callback?pidx=FAKE&status=Completed");
  expect((await getOrder(orderId)).status).not.toBe("PAID");
});

it("rejects a tampered eSewa payload", async () => {
  const payload = { ...validPayload, total_amount: "1" };   // signature now stale
  await GET(`/api/payments/esewa/callback?data=${b64(payload)}`);
  expect((await getOrder(orderId)).status).not.toBe("PAID");
});

it("fulfils exactly once under concurrent callbacks", async () => {
  await Promise.all([GET(validCallbackUrl), GET(validCallbackUrl), GET(validCallbackUrl)]);
  expect(await countGrants(orderId)).toBe(1);
});

it("ignores a client-supplied amount", async () => {
  const res = await POST("/api/payments/initiate", { orderId, provider: "khalti", amount: 1 });
  expect(res.body.amountPaisa ?? await storedAmount(orderId)).toBe(order.totalPaisa);
});
```
