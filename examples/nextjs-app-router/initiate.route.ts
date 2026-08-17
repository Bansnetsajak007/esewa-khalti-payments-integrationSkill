import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { esewaConfig, khaltiConfig, APP_BASE_URL } from "@/lib/payments/config";
import {
  buildEsewaCheckout,
  initiateKhaltiPayment,
  generateTransactionUuid,
} from "@/lib/payments/gateways";

/**
 * POST /api/payments/initiate   body: { orderId, provider }
 *
 * Note what the body does NOT contain: an amount. The price is read from the
 * order row. If the client could send it, the client could send 1.
 */
export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: { orderId?: string; provider?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const { orderId, provider } = body;
  if (!orderId || (provider !== "esewa" && provider !== "khalti")) {
    return NextResponse.json(
      { error: "orderId and provider ('esewa' | 'khalti') are required" },
      { status: 400 }
    );
  }

  // Scoped to the session user: without this, any authenticated user could
  // initiate payment against someone else's order.
  const order = await prisma.order.findFirst({
    where: { id: orderId, userId: session.user.id },
    select: { id: true, totalPaisa: true, status: true, title: true },
  });

  if (!order) return NextResponse.json({ error: "Order not found" }, { status: 404 });
  if (order.status === "PAID") {
    return NextResponse.json({ error: "Order already paid" }, { status: 409 });
  }

  const amountPaisa = order.totalPaisa; // authoritative

  try {
    if (provider === "esewa") {
      const transactionUuid = generateTransactionUuid("ORD");

      // Snapshot the expected amount now. Comparing against the order's price
      // at verification time would reject a valid payment if the price moved
      // mid-checkout -- or accept an underpayment if it dropped.
      const payment = await prisma.payment.create({
        data: {
          orderId: order.id,
          userId: session.user.id,
          provider: "esewa",
          expectedAmountPaisa: amountPaisa,
          esewaTransactionUuid: transactionUuid,
          status: "INITIATED",
        },
        select: { id: true },
      });

      const { formUrl, fields } = buildEsewaCheckout(esewaConfig, {
        amountPaisa,
        transactionUuid,
        // Same handler both ways: the verification call decides the outcome,
        // not which URL the browser landed on. failure_url also receives
        // PENDING transactions.
        successUrl: `${APP_BASE_URL}/api/payments/esewa/callback`,
        failureUrl: `${APP_BASE_URL}/api/payments/esewa/callback`,
      });

      // eSewa needs a real browser form POST; it can't be fetched. The client
      // renders these as hidden inputs verbatim.
      return NextResponse.json({ type: "form_post", paymentId: payment.id, formUrl, fields });
    }

    // --- Khalti ---
    // Row first, so it exists even if the process dies right after initiate.
    const payment = await prisma.payment.create({
      data: {
        orderId: order.id,
        userId: session.user.id,
        provider: "khalti",
        expectedAmountPaisa: amountPaisa,
        status: "INITIATED",
      },
      select: { id: true },
    });

    const { pidx, payment_url } = await initiateKhaltiPayment(khaltiConfig, {
      amountPaisa,
      // Khalti echoes this back on lookup -- a durable handle for tracing a
      // stray callback to a row.
      purchaseOrderId: payment.id,
      purchaseOrderName: order.title.slice(0, 100),
      returnUrl: `${APP_BASE_URL}/api/payments/khalti/callback`,
      websiteUrl: APP_BASE_URL,
      customerInfo: {
        name: session.user.name ?? undefined,
        email: session.user.email ?? undefined,
      },
    });

    await prisma.payment.update({ where: { id: payment.id }, data: { khaltiPidx: pidx } });

    return NextResponse.json({ type: "redirect", paymentId: payment.id, url: payment_url });
  } catch (err) {
    // Gateway errors carry merchant config details -- log them, don't return them.
    console.error("[payments] initiate failed", { orderId, provider, err });
    return NextResponse.json({ error: "Could not start payment" }, { status: 502 });
  }
}
