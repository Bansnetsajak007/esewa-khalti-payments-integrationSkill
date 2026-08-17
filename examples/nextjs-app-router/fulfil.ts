import "server-only";
import { prisma } from "@/lib/prisma";
import type { VerificationResult } from "./gateways";

/**
 * Mark a payment complete and grant the purchase -- exactly once.
 *
 * The conditional updateMany is the whole mechanism. Reading the row and
 * checking `status === 'COMPLETED'` first is NOT equivalent: two concurrent
 * callbacks can both read INITIATED before either writes. Letting the database
 * decide the winner is what actually prevents double-granting.
 *
 * Called from both the callback route and the reconciler. Deliberately one
 * code path -- a second implementation is a second place to get it wrong.
 */
export async function fulfilPayment(
  paymentId: string,
  result: Extract<VerificationResult, { outcome: "paid" }>
): Promise<boolean> {
  const claimed = await prisma.payment.updateMany({
    where: { id: paymentId, status: "INITIATED" },
    data: {
      status: "COMPLETED",
      providerRef: result.providerRef,
      verifiedAt: new Date(),
    },
  });

  // Someone else already handled it. Not an error -- users double-click and
  // the reconciler races late callbacks by design.
  if (claimed.count === 0) return false;

  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { orderId: true, userId: true },
  });

  // Everything with a side effect lives behind the guard. Grouped in a
  // transaction so a crash mid-grant doesn't leave a paid-but-ungranted order.
  await prisma.$transaction([
    prisma.order.update({ where: { id: payment.orderId }, data: { status: "PAID" } }),
    prisma.enrollment.create({
      data: { userId: payment.userId, orderId: payment.orderId },
    }),
  ]);

  return true;
}
