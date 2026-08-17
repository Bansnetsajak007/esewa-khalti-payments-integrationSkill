# Worked example — Next.js App Router + Prisma

A complete, type-checked integration of both gateways. Flattened here for
readability; the real paths are shown below.

| File here | Real path |
|---|---|
| `config.ts` | `lib/payments/config.ts` |
| `fulfil.ts` | `lib/payments/fulfil.ts` |
| `initiate.route.ts` | `app/api/payments/initiate/route.ts` |
| `esewa-callback.route.ts` | `app/api/payments/esewa/callback/route.ts` |
| `khalti-callback.route.ts` | `app/api/payments/khalti/callback/route.ts` |
| `PayButton.tsx` | `components/PayButton.tsx` |

The provider module these import as `@/lib/payments/gateways` is
`assets/typescript/payments.ts`, copied in unchanged.

This is a reference, not a drop-in: it assumes `@/lib/prisma`, `@/lib/auth`
(any session library) and a Prisma schema matching
`references/integration-patterns.md`. Adapt to the host project's conventions.

## Verified

Type-checks clean under `--strict`. The route logic passes 13 tests covering
the happy path, five replays, four concurrent callbacks, forged signatures,
underpayment, a forged `COMPLETE` status contradicted by the status API, a
missing `?data` parameter, an unknown transaction UUID, pending handling, and
reconciler recovery.

## Prisma schema

```prisma
model Payment {
  id                    String    @id @default(cuid())
  orderId               String
  userId                String
  provider              String    // "esewa" | "khalti"
  expectedAmountPaisa   Int       // snapshot at initiation
  status                String    @default("INITIATED")
  esewaTransactionUuid  String?   @unique   // replay defence
  khaltiPidx            String?   @unique   // replay defence
  providerRef           String?
  createdAt             DateTime  @default(now())
  verifiedAt            DateTime?

  order Order @relation(fields: [orderId], references: [id])
  user  User  @relation(fields: [userId], references: [id])

  @@index([status, createdAt])
}
```

The two `@unique` attributes are load-bearing — they are the database
enforcing single-use, which application-level checks cannot do under
concurrency.

## Local development

Khalti validates `return_url` and `website_url` as reachable URLs, so
`localhost` won't work. Run a tunnel and point `APP_BASE_URL` at it:

```bash
cloudflared tunnel --url http://localhost:3000
# or: ngrok http 3000
```

eSewa's redirect is browser-driven and tolerates localhost, but keeping one
`APP_BASE_URL` for both is simpler.
