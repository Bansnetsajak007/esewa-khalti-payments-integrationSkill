"""
eSewa + Khalti — framework-agnostic provider modules.

Standard library plus `requests`. Works under Django, FastAPI, Flask or a plain
script. Adapt naming, exceptions and logging to the host codebase rather than
pasting verbatim; the value is the field ordering, unit handling and
verification logic.

The unit split is the thing to preserve: eSewa works in RUPEES, Khalti works in
INTEGER PAISA. Keep money in paisa internally and convert at the edges.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import re
import secrets
import time
from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal
from typing import Any, Literal

import requests

Env = Literal["sandbox", "production"]

ESEWA_URLS: dict[str, dict[str, str]] = {
    "sandbox": {
        "form": "https://rc-epay.esewa.com.np/api/epay/main/v2/form",
        "status": "https://rc.esewa.com.np/api/epay/transaction/status/",
    },
    "production": {
        "form": "https://epay.esewa.com.np/api/epay/main/v2/form",
        "status": "https://esewa.com.np/api/epay/transaction/status/",
    },
}

KHALTI_URLS: dict[str, str] = {
    "sandbox": "https://dev.khalti.com/api/v2/",
    "production": "https://khalti.com/api/v2/",
}

TXN_UUID_RE = re.compile(r"^[a-zA-Z0-9-]+$")


class PaymentError(Exception):
    """Gateway or configuration problem. Distinct from a declined payment."""


# ---------------------------------------------------------------------------
# Money
# ---------------------------------------------------------------------------


def to_paisa(rupees: Decimal | str | int) -> int:
    """Rupees -> integer paisa, half-up. Decimal avoids float drift."""
    return int((Decimal(str(rupees)) * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def to_rupee_string(paisa: int) -> str:
    """Paisa -> the plain rupee string eSewa expects.

    Deliberately avoids locale formatting: a thousands separator both breaks
    the HMAC and is rejected as a number. Whatever this returns must be BOTH
    signed and posted -- never re-format it in between.
    """
    value = (Decimal(paisa) / 100).quantize(Decimal("0.01"))
    return str(value.to_integral_value()) if value == value.to_integral_value() else str(value)


# ---------------------------------------------------------------------------
# eSewa
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class EsewaConfig:
    product_code: str  # "EPAYTEST" in sandbox
    secret_key: str
    env: Env = "sandbox"


def _hmac_b64(message: str, secret: str) -> str:
    return base64.b64encode(
        hmac.new(secret.encode("utf-8"), message.encode("utf-8"), hashlib.sha256).digest()
    ).decode("ascii")


def _esewa_message(fields: dict[str, Any], signed_field_names: str) -> str:
    """`k=v,k=v` in the exact order of signed_field_names, no whitespace.

    Order and formatting are both load-bearing.
    """
    return ",".join(f"{name}={fields[name]}" for name in signed_field_names.split(","))


def generate_transaction_uuid(prefix: str = "TXN") -> str:
    """eSewa accepts alphanumerics and hyphens only.

    Colons (ISO timestamps), underscores and dots are rejected -- which is why
    this is generated rather than derived from a date string.
    """
    safe = re.sub(r"[^a-zA-Z0-9]", "", prefix)
    return f"{safe}-{int(time.time() * 1000)}-{secrets.token_hex(4)}"


def build_esewa_checkout(
    config: EsewaConfig,
    *,
    amount_paisa: int,
    transaction_uuid: str,
    success_url: str,
    failure_url: str,
    tax_paisa: int = 0,
    service_charge_paisa: int = 0,
    delivery_charge_paisa: int = 0,
) -> tuple[str, dict[str, str]]:
    """Field set for the checkout form.

    Render these as hidden inputs and have the browser POST them to the
    returned URL. This is a form submission, not an API call -- the response is
    a page the user must see.

    `amount_paisa` should come from your own database, never a request body.
    """
    if not TXN_UUID_RE.match(transaction_uuid):
        raise PaymentError(
            f'transaction_uuid "{transaction_uuid}" is invalid: alphanumerics and hyphens only'
        )

    # eSewa validates this sum independently of the signature.
    total_paisa = amount_paisa + tax_paisa + service_charge_paisa + delivery_charge_paisa
    signed_field_names = "total_amount,transaction_uuid,product_code"

    fields = {
        "amount": to_rupee_string(amount_paisa),
        "tax_amount": to_rupee_string(tax_paisa),
        "total_amount": to_rupee_string(total_paisa),
        "transaction_uuid": transaction_uuid,
        "product_code": config.product_code,
        "product_service_charge": to_rupee_string(service_charge_paisa),
        "product_delivery_charge": to_rupee_string(delivery_charge_paisa),
        "success_url": success_url,
        "failure_url": failure_url,
        "signed_field_names": signed_field_names,
    }

    # Signed from the same dict that gets posted -- the only way to guarantee
    # the values are byte-identical.
    fields["signature"] = _hmac_b64(_esewa_message(fields, signed_field_names), config.secret_key)
    return ESEWA_URLS[config.env]["form"], fields


def decode_esewa_callback(data: str) -> dict[str, Any]:
    """Decode the base64 `?data=` parameter, tolerating query-string mangling.

    Query decoding turns '+' into a space and some frameworks strip '='
    padding; both are repaired here.
    """
    cleaned = data.strip().replace(" ", "+")
    cleaned += "=" * (-len(cleaned) % 4)
    try:
        return json.loads(base64.b64decode(cleaned))
    except (binascii.Error, ValueError) as exc:
        raise PaymentError(f"could not decode eSewa callback payload: {exc}") from exc


def verify_esewa_callback(payload: dict[str, Any], secret_key: str) -> bool:
    """Verify the callback's own signature.

    The message is rebuilt from the payload's own signed_field_names, in that
    order. The final field is signed_field_names itself, whose value contains
    commas -- correct, do not escape them. total_amount may arrive as
    "1,000.0"; hash it exactly as received.

    Authenticity only. A genuine payload can still be replayed, so this never
    substitutes for the status check plus a uniqueness constraint.
    """
    names = payload.get("signed_field_names")
    received = payload.get("signature")
    if not names or not received:
        return False
    if any(name not in payload for name in names.split(",")):
        return False
    return hmac.compare_digest(_hmac_b64(_esewa_message(payload, names), secret_key), received)


def check_esewa_status(
    config: EsewaConfig, transaction_uuid: str, total_amount: str, timeout: int = 15
) -> dict[str, Any]:
    """The authoritative check.

    `total_amount` must match what was originally submitted or eSewa reports
    the transaction as missing rather than as a mismatch.
    """
    response = requests.get(
        ESEWA_URLS[config.env]["status"],
        params={
            "product_code": config.product_code,
            "total_amount": total_amount,
            "transaction_uuid": transaction_uuid,
        },
        timeout=timeout,
    )
    try:
        payload = response.json()
    except ValueError as exc:
        # Usually a wrong status host -- several sandbox hosts circulate and
        # not all stayed live. See references/esewa.md.
        raise PaymentError(
            f"eSewa status check returned non-JSON (HTTP {response.status_code}): "
            f"{response.text[:200]}"
        ) from exc

    if payload.get("code") == 0:
        raise PaymentError("eSewa status service unavailable -- retry with backoff, do not mark failed")
    return payload


# ---------------------------------------------------------------------------
# Khalti
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class KhaltiConfig:
    secret_key: str  # server-side only, never shipped to a client
    env: Env = "sandbox"


def _khalti_post(config: KhaltiConfig, path: str, body: dict[str, Any], timeout: int = 15) -> dict[str, Any]:
    response = requests.post(
        f"{KHALTI_URLS[config.env]}{path}",
        json=body,
        headers={
            # The "Key " prefix is mandatory; without it Khalti reports missing
            # credentials rather than a bad key.
            "Authorization": f"Key {config.secret_key}",
            "Content-Type": "application/json",
        },
        timeout=timeout,
    )
    try:
        payload = response.json()
    except ValueError as exc:
        raise PaymentError(
            f"Khalti {path} returned non-JSON (HTTP {response.status_code}): {response.text[:200]}"
        ) from exc

    # Expired and "User canceled" come back as HTTP 400 with a valid body, so
    # never raise_for_status() here -- a routine cancellation is not an error.
    if not response.ok and "status" not in payload:
        raise PaymentError(f"Khalti {path} failed (HTTP {response.status_code}): {payload}")
    return payload


def initiate_khalti_payment(
    config: KhaltiConfig,
    *,
    amount_paisa: int,
    purchase_order_id: str,
    purchase_order_name: str,
    return_url: str,
    website_url: str,
    customer_info: dict[str, str] | None = None,
    extra: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Returns pidx, payment_url, expires_at, expires_in.

    Persist `pidx` against the order BEFORE redirecting -- if the user closes
    the tab it is the only way to find out what happened.

    Any `merchant_`-prefixed key in `extra` is echoed back on lookup, which is a
    clean way to carry a correlation ID.
    """
    if not isinstance(amount_paisa, int) or isinstance(amount_paisa, bool):
        raise PaymentError(f"Khalti amount must be an integer in paisa, got {amount_paisa!r}")
    if amount_paisa < 1000:
        raise PaymentError(
            f"Khalti minimum is Rs 10 (1000 paisa), got {amount_paisa} -- did you pass rupees?"
        )

    body: dict[str, Any] = {
        "return_url": return_url,
        "website_url": website_url,
        "amount": amount_paisa,
        "purchase_order_id": purchase_order_id,
        "purchase_order_name": purchase_order_name,
    }
    if customer_info:
        body["customer_info"] = customer_info
    if extra:
        body.update(extra)
    return _khalti_post(config, "epayment/initiate/", body)


def lookup_khalti_payment(config: KhaltiConfig, pidx: str) -> dict[str, Any]:
    """The authoritative check.

    The redirect query parameters are unsigned and forgeable -- take only
    `pidx` from them and call this.
    """
    return _khalti_post(config, "epayment/lookup/", {"pidx": pidx})


# ---------------------------------------------------------------------------
# Shared verification result
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class VerificationResult:
    # "paid"     -> fulfil, idempotently
    # "pending"  -> hold; re-check later. Never fulfil, never hard-fail.
    # "failed"   -> abandoned/cancelled/expired
    # "mismatch" -> amount disagrees; treat as fraud and log loudly
    outcome: Literal["paid", "pending", "failed", "mismatch"]
    provider_ref: str | None = None
    amount_paisa: int | None = None
    reason: str | None = None


def evaluate_khalti(lookup: dict[str, Any], expected_amount_paisa: int) -> VerificationResult:
    status = lookup.get("status")
    if status in ("Pending", "Initiated"):
        return VerificationResult("pending")
    if status != "Completed":
        return VerificationResult("failed", reason=str(status))
    if lookup.get("refunded"):
        return VerificationResult("failed", reason="Refunded")

    actual = int(lookup.get("total_amount", -1))
    if actual != expected_amount_paisa:
        return VerificationResult(
            "mismatch",
            reason=f"expected {expected_amount_paisa} paisa, gateway reported {actual}",
        )
    return VerificationResult(
        "paid",
        provider_ref=lookup.get("transaction_id") or lookup.get("pidx"),
        amount_paisa=actual,
    )


def evaluate_esewa(status_payload: dict[str, Any], expected_amount_paisa: int) -> VerificationResult:
    status = status_payload.get("status")
    if status in ("PENDING", "AMBIGUOUS"):
        return VerificationResult("pending")
    if status != "COMPLETE":
        return VerificationResult("failed", reason=str(status))

    # eSewa returns a float and may include a thousands separator; compare in
    # integer paisa to avoid drift.
    raw = str(status_payload.get("total_amount", "0")).replace(",", "")
    actual = to_paisa(raw)
    if actual != expected_amount_paisa:
        return VerificationResult(
            "mismatch",
            reason=f"expected {expected_amount_paisa} paisa, gateway reported {actual}",
        )
    return VerificationResult(
        "paid",
        provider_ref=status_payload.get("ref_id") or status_payload.get("transaction_uuid"),
        amount_paisa=actual,
    )
