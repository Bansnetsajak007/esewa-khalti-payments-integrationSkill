# esewa-khalti-payments

An [Agent Skill](https://docs.claude.com/en/docs/agents-and-tools/agent-skills/overview) that teaches AI coding agents to integrate **eSewa** and **Khalti** — Nepal's two dominant payment gateways — into web and mobile applications, correctly and securely.

Drop it into your agent, say *"add Khalti checkout to my app"*, and the agent gets the exact field orderings, signature rules, verification flow and failure modes instead of reconstructing them from half-remembered blog posts.

## Why this exists

Both gateways are redirect-based hosted checkouts, and neither sends a reliable server-to-server webhook for the web flow. That makes one step load-bearing: **the server must independently ask the gateway what happened** before releasing anything. A large share of eSewa/Khalti integrations in the wild skip it, and several widely-copied tutorials actively teach patterns that leak the merchant secret key into the browser bundle.

The skill encodes what the official docs, the community write-ups, and a few hours of verification collectively imply — including places where they contradict each other.

## What's inside

```
esewa-khalti-payments/
├── SKILL.md                            Workflow, security invariants, flow selection
├── references/
│   ├── esewa.md                        ePay v2 + Intent: fields, signing, callbacks, status API
│   ├── khalti.md                       ePayment v2 (KPG-2): initiate, pidx, lookup, limits
│   ├── mobile.md                       Khalti SDKs, eSewa Intent deeplink, React Native WebView
│   ├── integration-patterns.md         Schema, routes, idempotent fulfilment, reconciler
│   └── troubleshooting.md              Symptom → cause → fix
├── scripts/
│   └── esewa_signature.py              Sign / verify / decode CLI (stdlib only)
├── assets/
│   ├── typescript/payments.ts          Dependency-free provider module
│   ├── python/payments.py              Same, for Python
│   └── env.example                     Both gateways, both environments
└── examples/
    └── nextjs-app-router/              Complete worked example, type-checked
```

Both reference implementations are tested to produce byte-identical signatures matching eSewa's published example, and the TypeScript type-checks clean under `--strict`.

## Install

**Claude Code** — copy the folder into your skills directory:

```bash
git clone https://github.com/<you>/esewa-khalti-payments.git
mkdir -p ~/.claude/skills && cp -r esewa-khalti-payments ~/.claude/skills/
```

Project-scoped instead: `.claude/skills/` in the repo root, so it ships with the codebase and your team gets it automatically.

**Claude.ai / Claude Desktop** — upload the `.skill` bundle from Releases via Settings → Capabilities → Skills.

**Other agents** (Cursor, Windsurf, Copilot, Cline, Continue) — these don't yet read the Agent Skills format natively, but the content is plain Markdown. Point your rules file at `SKILL.md`, or paste the relevant reference into context.

## Using it

Just describe the task. The skill activates on eSewa, Khalti, `pidx`, `EPAYTEST`, "Nepali payment gateway" and related phrasing:

- "Add eSewa checkout to my Next.js store"
- "Integrate Khalti into this Django app"
- "Why does eSewa keep saying invalid signature?"
- "My Khalti callback says Completed but the order never updates"
- "Wire up Khalti in my Flutter app"

For debugging signatures directly, the script runs standalone with no dependencies:

```bash
python scripts/esewa_signature.py selftest
python scripts/esewa_signature.py sign --total-amount 100 --uuid ORDER-1042
python scripts/esewa_signature.py verify 'eyJ0cmFuc2FjdGlvbl9jb2RlIjoi...'
```

## A few things it gets right that the docs don't say

- **eSewa's first worked example is stale.** The signature the docs give for `total_amount=100,transaction_uuid=11-201-13` cannot be reproduced from the published UAT secret. Their second example verifies exactly. Developers have rewritten working code chasing this.
- **`NEXT_PUBLIC_ESEWA_SECRET_KEY` is a live vulnerability**, not a naming quirk — and it appears in the most-shared integration tutorial.
- **Three different eSewa sandbox status hosts** circulate and not all stayed live.
- **eSewa's `failure_url` receives pending transactions**, so the naive handler marks settling payments as permanently failed.
- **Khalti's `Expired` and `User canceled` return HTTP 400** with valid bodies — clients that throw on non-2xx turn a routine cancellation into a 500.
- **eSewa quotes rupees, Khalti quotes integer paisa.** The single most common bug when both share a code path.

## Contributing

Both gateways change their APIs without much announcement. If something here is out of date, or you've hit a failure mode that isn't in `troubleshooting.md`, open an issue or PR — real-world gotchas are the most valuable thing this can collect.

Please don't include real merchant credentials in issues. The sandbox values in this repo are the public test credentials from the official documentation.

## Disclaimer

Community project, not affiliated with or endorsed by eSewa (F1Soft) or Khalti (IME). API details reflect the official documentation as of August 2026 and may drift — verify against the current docs before going live:

- eSewa — https://developer.esewa.com.np/
- Khalti — https://docs.khalti.com/

You are responsible for the security of your own integration. The checklist in `SKILL.md` covers the common failure modes; it is not a substitute for a review appropriate to the money you're moving.

## License

MIT
