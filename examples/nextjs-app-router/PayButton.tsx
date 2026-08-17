"use client";

import { useState } from "react";

/**
 * Client-side: knows an order ID and nothing else. No keys, no amounts, no
 * gateway URLs -- everything comes back from the server.
 */
export function PayButton({ orderId }: { orderId: string }) {
  const [loading, setLoading] = useState<"esewa" | "khalti" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function pay(provider: "esewa" | "khalti") {
    setLoading(provider);
    setError(null);
    try {
      const res = await fetch("/api/payments/initiate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId, provider }), // no amount
      });

      if (!res.ok) throw new Error((await res.json()).error ?? "Could not start payment");
      const data = await res.json();

      if (data.type === "redirect") {
        window.location.href = data.url; // Khalti
      } else {
        postToEsewa(data.formUrl, data.fields);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
      setLoading(null);
    }
  }

  return (
    <div className="space-y-3">
      <button onClick={() => pay("esewa")} disabled={loading !== null}>
        {loading === "esewa" ? "Redirecting…" : "Pay with eSewa"}
      </button>
      <button onClick={() => pay("khalti")} disabled={loading !== null}>
        {loading === "khalti" ? "Redirecting…" : "Pay with Khalti"}
      </button>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

/**
 * eSewa requires a real browser form POST -- fetch can't do it, because the
 * response is a page the user has to see.
 *
 * Values are inserted exactly as the server produced them. Any reformatting
 * here (Number() round-trip, toLocaleString, rounding) changes the bytes the
 * signature was computed over and the payment is rejected as tampered.
 */
function postToEsewa(formUrl: string, fields: Record<string, string>) {
  const form = document.createElement("form");
  form.method = "POST";
  form.action = formUrl;

  for (const [name, value] of Object.entries(fields)) {
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = name;
    input.value = value;
    form.appendChild(input);
  }

  document.body.appendChild(form);
  form.submit();
}
