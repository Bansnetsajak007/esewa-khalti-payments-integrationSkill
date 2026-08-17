import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { esewaConfig, APP_BASE_URL } from "@/lib/payments/config";
import {
  decodeEsewaCallback,
  verifyEsewaCallback,
  checkEsewaStatus,
  evaluateEsewa,
} from "@/lib/payments/gateways";
import { fulfilPayment } from "@/lib/payments/fulfil";

const redirect = (path: string) => NextResponse.redirect(`${APP_BASE_URL}${path}`);

/**
 * GET /api/payments/esewa/callback
 *
 * Must be GET -- this is a browser redirect, not an API call.
 * Serves both success_url and failure_url.
 */
export async function GET(req: NextRequest) {
  const data = req.nextUrl.searchParams.get("data");

  // failure_url arrives with no ?data= at all. Nothing to verify, but also
  // nothing proven -- the reconciler still owns any INITIATED row.
  if (!data) return redirect("/checkout/failed");

  let payload;
  try {
    payload = decodeEsewaCallback(data);
  } catch (err) {
    console.warn("[payments] esewa callback undecodable", err);
    return redirect("/checkout/failed");
  }

  // Step 1 -- authenticity. Proves eSewa produced this payload.
  if (!verifyEsewaCallback(payload, esewaConfig.secretKey)) {
    console.error("[payments] esewa signature invalid", {
      uuid: payload.transaction_uuid,
    });
    return redirect("/checkout/failed");
  }

  const payment = await prisma.payment.findUnique({
    where: { esewaTransactionUuid: payload.transaction_uuid },
    select: { id: true, orderId: true, expectedAmountPaisa: true, status: true },
  });
  if (!payment) return redirect("/checkout/failed");

  // Already done (refresh, double-click). Idempotent: just show success.
  if (payment.status === "COMPLETED") {
    return redirect(`/checkout/success?order=${payment.orderId}`);
  }

  // Step 2 -- liveness. A valid signature proves origin, not that the payment
  // happened now; an old genuine payload can be replayed. Both checks needed.
  let result;
  try {
    result = evaluateEsewa(
      await checkEsewaStatus(esewaConfig, payload.transaction_uuid, payload.total_amount),
      payment.expectedAmountPaisa
    );
  } catch (err) {
    // eSewa unreachable. Leave the row INITIATED for the reconciler rather
    // than failing a payment that may well have succeeded.
    console.error("[payments] esewa status check failed", err);
    return redirect(`/checkout/processing?order=${payment.orderId}`);
  }

  switch (result.outcome) {
    case "paid":
      await fulfilPayment(payment.id, result);
      return redirect(`/checkout/success?order=${payment.orderId}`);

    case "pending":
      // Deliberately not written as FAILED.
      return redirect(`/checkout/processing?order=${payment.orderId}`);

    case "mismatch":
      console.error("[payments] AMOUNT MISMATCH", {
        paymentId: payment.id,
        reason: result.reason,
      });
      await prisma.payment.updateMany({
        where: { id: payment.id, status: "INITIATED" },
        data: { status: "FAILED" },
      });
      return redirect("/checkout/failed");

    case "failed":
      await prisma.payment.updateMany({
        where: { id: payment.id, status: "INITIATED" },
        data: { status: "FAILED" },
      });
      return redirect("/checkout/failed");
  }
}
