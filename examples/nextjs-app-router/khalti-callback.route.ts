import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { khaltiConfig, APP_BASE_URL } from "@/lib/payments/config";
import { lookupKhaltiPayment, evaluateKhalti } from "@/lib/payments/gateways";
import { fulfilPayment } from "@/lib/payments/fulfil";

const redirect = (path: string) => NextResponse.redirect(`${APP_BASE_URL}${path}`);

/**
 * GET /api/payments/khalti/callback
 *
 * Must be GET. A POST-only route 405s Khalti's redirect and strands a user who
 * has already paid.
 *
 * Khalti's callback parameters are UNSIGNED -- no HMAC, nothing to check them
 * against. `?status=Completed` is typeable by anyone. The only parameter used
 * here is pidx, purely to identify which payment to look up.
 */
export async function GET(req: NextRequest) {
  const pidx = req.nextUrl.searchParams.get("pidx");
  if (!pidx) return redirect("/checkout/failed");

  const payment = await prisma.payment.findUnique({
    where: { khaltiPidx: pidx },
    select: { id: true, orderId: true, expectedAmountPaisa: true, status: true },
  });
  if (!payment) return redirect("/checkout/failed");

  if (payment.status === "COMPLETED") {
    return redirect(`/checkout/success?order=${payment.orderId}`);
  }

  let result;
  try {
    result = evaluateKhalti(
      await lookupKhaltiPayment(khaltiConfig, pidx),
      payment.expectedAmountPaisa
    );
  } catch (err) {
    console.error("[payments] khalti lookup failed", err);
    return redirect(`/checkout/processing?order=${payment.orderId}`);
  }

  switch (result.outcome) {
    case "paid":
      await fulfilPayment(payment.id, result);
      return redirect(`/checkout/success?order=${payment.orderId}`);

    case "pending":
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
