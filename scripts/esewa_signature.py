#!/usr/bin/env python3
"""
eSewa signature toolkit — generate, verify, and decode.

Signature mismatches are eSewa's most common failure and the error message never
says which field is wrong. This tool lets you compute the expected value
independently of your application code, so you can diff the two instead of
guessing.

Standard library only. No installation required.

Usage
-----
  # Signature for an outgoing checkout form
  esewa_signature.py sign --total-amount 100 --uuid ORDER-1042 --product-code EPAYTEST

  # Same, with an explicit secret (defaults to the public UAT key)
  esewa_signature.py sign --total-amount 100 --uuid ORDER-1042 \
      --product-code EPAYTEST --secret '8gBm/:&EnhH.1/q'

  # Sign an arbitrary field set (Intent, or a custom signed_field_names)
  esewa_signature.py sign-fields \
      --fields product_code=INTENT,amount=100,transaction_uuid=txn-1 \
      --secret 'LB0REg8HUSw3MTYrI1s6JTE8Kyc6JyAqJiA3MQ=='

  # Decode the ?data= payload from a success callback
  esewa_signature.py decode 'eyJ0cmFuc2FjdGlvbl9jb2RlIjoi...'

  # Decode AND verify the response signature in one step
  esewa_signature.py verify 'eyJ0cmFuc2FjdGlvbl9jb2RlIjoi...'

Exit codes: 0 success / verified, 1 verification failed, 2 bad input.
"""

import argparse
import base64
import binascii
import hashlib
import hmac
import json
import sys

UAT_SECRET = "8gBm/:&EnhH.1/q"
UAT_INTENT_KEY = "LB0REg8HUSw3MTYrI1s6JTE8Kyc6JyAqJiA3MQ=="


def sign(message: str, secret: str) -> str:
    """HMAC-SHA256 over `message`, base64-encoded. This is the whole algorithm."""
    digest = hmac.new(secret.encode("utf-8"), message.encode("utf-8"), hashlib.sha256).digest()
    return base64.b64encode(digest).decode("ascii")


def build_message(pairs) -> str:
    """Join ordered (key, value) pairs as k=v,k=v with no whitespace."""
    return ",".join(f"{k}={v}" for k, v in pairs)


def decode_payload(data: str) -> dict:
    """Decode the base64 ?data= parameter from an eSewa success redirect.

    Tolerates the two manglings query strings inflict on base64: '+' turned into
    a space by form decoding, and stripped '=' padding.
    """
    cleaned = data.strip().replace(" ", "+")
    cleaned += "=" * (-len(cleaned) % 4)
    try:
        raw = base64.b64decode(cleaned)
    except (binascii.Error, ValueError) as exc:
        raise SystemExit(f"error: not valid base64 ({exc})")
    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        raise SystemExit(f"error: decoded but not valid JSON ({exc})\ndecoded bytes: {raw!r}")


def message_from_response(payload: dict) -> str:
    """Rebuild the signed message from a response using its own signed_field_names.

    The order comes from the response, not from your request, and the last field
    is `signed_field_names` itself -- whose value legitimately contains commas.
    """
    names = payload.get("signed_field_names")
    if not names:
        raise SystemExit("error: response has no signed_field_names field")
    missing = [n for n in names.split(",") if n not in payload]
    if missing:
        raise SystemExit(f"error: signed_field_names references absent fields: {', '.join(missing)}")
    return build_message((n, payload[n]) for n in names.split(","))


def report_signature(message: str, secret: str) -> None:
    print(f"message:   {message}")
    print(f"secret:    {len(secret)} chars, ends {secret[-3:]!r}")
    print(f"signature: {sign(message, secret)}")


def cmd_sign(args) -> int:
    report_signature(
        build_message([
            ("total_amount", args.total_amount),
            ("transaction_uuid", args.uuid),
            ("product_code", args.product_code),
        ]),
        args.secret,
    )
    return 0


def cmd_sign_fields(args) -> int:
    pairs = []
    for chunk in args.fields.split(","):
        if "=" not in chunk:
            raise SystemExit(f"error: '{chunk}' is not key=value")
        k, v = chunk.split("=", 1)
        pairs.append((k, v))
    report_signature(build_message(pairs), args.secret)
    return 0


def cmd_decode(args) -> int:
    print(json.dumps(decode_payload(args.data), indent=2))
    return 0


def cmd_selftest(args) -> int:
    """Check the implementation against a vector confirmed from eSewa's own form example.

    Worth knowing: eSewa's docs show two worked examples. The one tied to their
    sample HTML form (total_amount=110, uuid=241028) reproduces exactly and is
    used here. The other -- '4Ov7pCI1zIOdwtV2BRMUNjz1upIlT/COTxfLhWvVurE=' for
    total_amount=100,transaction_uuid=11-201-13 -- cannot be reproduced from the
    UAT secret or any obvious variant of it, and appears to be stale. Do not use
    it to validate your implementation; you will chase a bug that isn't there.
    """
    message = "total_amount=110,transaction_uuid=241028,product_code=EPAYTEST"
    expected = "i94zsd3oXF6ZsSr/kGqT4sSzYQzjj1W/waxjWyRwaME="
    actual = sign(message, UAT_SECRET)
    print(f"message:  {message}")
    print(f"expected: {expected}")
    print(f"actual:   {actual}")
    if hmac.compare_digest(expected, actual):
        print("\nPASS -- signing matches eSewa's documented form example.")
        return 0
    print("\nFAIL -- unexpected; the UAT secret may have been altered in this file.")
    return 1


def cmd_verify(args) -> int:
    payload = decode_payload(args.data)
    print(json.dumps(payload, indent=2))
    print()

    received = payload.get("signature")
    if not received:
        raise SystemExit("error: payload has no signature field")

    message = message_from_response(payload)
    expected = sign(message, args.secret)

    print(f"message:   {message}")
    print(f"expected:  {expected}")
    print(f"received:  {received}")
    print()

    if hmac.compare_digest(expected, received):
        print("SIGNATURE OK -- payload is authentic.")
        print("Still call the status-check API: a genuine payload can be replayed.")
        return 0

    print("SIGNATURE MISMATCH -- do not trust this payload.")
    print("Most likely: wrong secret (sandbox vs production), or the values were")
    print("reformatted after eSewa signed them. Note that total_amount may")
    print("legitimately arrive as '1,000.0' and must be hashed exactly as received.")
    return 1


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Generate and verify eSewa ePay v2 HMAC-SHA256 signatures.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("sign", help="signature for a standard checkout form")
    p.add_argument("--total-amount", required=True, help="exactly as posted, e.g. 100 or 100.0")
    p.add_argument("--uuid", required=True, help="transaction_uuid")
    p.add_argument("--product-code", default="EPAYTEST")
    p.add_argument("--secret", default=UAT_SECRET)
    p.set_defaults(func=cmd_sign)

    p = sub.add_parser("sign-fields", help="signature over an arbitrary ordered field set")
    p.add_argument("--fields", required=True, help="k=v,k=v in signing order")
    p.add_argument("--secret", default=UAT_SECRET)
    p.set_defaults(func=cmd_sign_fields)

    p = sub.add_parser("selftest", help="check signing against a known-good vector")
    p.set_defaults(func=cmd_selftest)

    p = sub.add_parser("decode", help="decode a base64 ?data= callback payload")
    p.add_argument("data")
    p.set_defaults(func=cmd_decode)

    p = sub.add_parser("verify", help="decode a callback and check its signature")
    p.add_argument("data")
    p.add_argument("--secret", default=UAT_SECRET)
    p.set_defaults(func=cmd_verify)

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
