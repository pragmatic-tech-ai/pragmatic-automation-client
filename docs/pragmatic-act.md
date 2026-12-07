# `pragmatic-act` — the coordinator's hands

`pragmatic-act` acts on a Pragmatic console as the coordinator's realm **service identity** (`agent:coordinator`),
authenticated by a KMS-signed `private_key_jwt` — never a password. It is a thin face over the `act` core in this
package; the identical core backs the MCP adapter (Lane E). **Enforcement stays on the server** (the console's
catalogue + ceiling + approval gate); the CLI cannot widen authority. It reports an honest, structured result:
**executed**, **refused-and-pointed**, **queued** for a human, **approval-refused**, **approval-expired**, or
**conflict**.

## Install

From GitHub Packages (the org registry; a `CI_TOKEN` with `read:packages` in the environment):

```
npm i -g @pragmatic-tech-ai/pragmatic-automation-client
```

The package registers the `pragmatic-act` bin. (`.npmrc`: `@pragmatic-tech-ai:registry=https://npm.pkg.github.com`
and `//npm.pkg.github.com/:_authToken=${CI_TOKEN}`.)

## Configure

The config path is `PRAGMATIC_ACT_CONFIG`, else `<home>/.pragmatic/act.json`, else `--config <path>`. It holds **no
secret** — only a path to the GCP service-account key file that authorizes the KMS signing call.

```json
{
  "kms": { "project": "pragmatic-ops", "location": "europe-west3", "keyRing": "mvp-ops", "cryptoKey": "coordinator-assertion", "cryptoKeyVersion": "1", "serviceAccountKeyFile": "C:/Users/me/.secrets/gcp-pragmatic-identity.json" },
  "consoles": {
    "platform": { "kind": "platform", "baseUrl": "https://admin.pragmatic-tech.ai", "resource": "pragmatic-platform-admin", "issuer": "https://pragmatic-001-mbtn-idp.hives.pragmatic-tech.ai/realms/pragmatic-001", "clientId": "coordinator", "consoleUrl": "https://admin.pragmatic-tech.ai" }
  }
}
```

- `<name>` (the console key, e.g. `platform`, `ledger`, `tenant-acme`) is what the CLI addresses. Each may have its own
  realm `issuer`/`clientId`.
- `kind` is `platform` | `tenant` | `ledger` and prefixes the action id. (`cabinet` is catalogue-only — no automation
  endpoint — and has no profile here.)
- All URLs must be `https` (loopback `http` is allowed for the test fakes); `serviceAccountKeyFile` must be absolute.

## Grammar

```
pragmatic-act <console> <area> <verb> [--param k=v]... [--body-file <path>|-] [--wait] [--timeout <seconds>] [--approval <id>] [--config <path>]
pragmatic-act <console> actions [<query>] [--config <path>]
pragmatic-act <console> approval <id> [--config <path>]
pragmatic-act [<console>] approvals [--status <s>] [--config <path>]
pragmatic-act --help
```

- The action id is `<kind of the console>.<area>.<verb>`.
- **Bodies come only from `--body-file <path>` or `--body-file -` (stdin).** There is deliberately **no `--body` flag**,
  because a body may carry a Sensitive value and argv is not private.
- `--param k=v` is repeatable and fills the route's `:name` path segments (percent-encoded).
- `actions`, `approval` and `approvals` are reserved second-position keywords (`approvals` alone, with no console,
  lists every console). `--status` applies only to `approvals`; anywhere else it is a usage error (exit 64).
- `--wait` turns the not-present queue flow into an in-chat one: it polls the approval until a human resolves it, then
  redeems automatically.

## Output

**stdout** carries exactly one JSON document per run — the outcome — pretty-printed. **stderr** carries only human
diagnostics. The exit code is the machine signal.

```jsonc
// executed (exit 0)
{ "kind": "executed", "console": "platform", "requestedAction": "platform.tenants.resume", "local": false, "consoleUrl": "https://admin.pragmatic-tech.ai", "status": 200, "body": { "applied": true } }

// refused-and-pointed (exit 2) — a None action, refused locally with no call (local: true), or the server's 403
{ "kind": "refused", "console": "platform", "requestedAction": "platform.operators.reset-password", "local": true, "ceiling": "none", "reason": "ceiling", "consoleUrl": "https://admin.pragmatic-tech.ai" }

// queued (exit 3) — not success; carries the approval, where the owner approves it, and the exact re-run command
{ "kind": "queued", "console": "platform", "requestedAction": "platform.tenants.suspend", "local": false, "consoleUrl": "https://admin.pragmatic-tech.ai", "status": 202,
  "approval": { "id": "ap_7f3a", "status": "pending", "action": "platform.tenants.suspend", "expiresAt": "2026-12-13T00:00:00.000Z", "link": "https://admin.pragmatic-tech.ai/approvals/ap_7f3a" },
  "next": "pragmatic-act platform tenants suspend --param id=t1 --body-file ./body.json --approval ap_7f3a",
  "approve": "https://admin.pragmatic-tech.ai/approvals/ap_7f3a" }

// approval-refused (exit 4) / approval-expired (exit 5)
{ "kind": "approval-refused", "console": "platform", "requestedAction": "platform.tenants.suspend", "local": false, "reason": "not now", "consoleUrl": "https://admin.pragmatic-tech.ai", "approval": { "id": "ap_7f3a", "status": "refused", "action": "platform.tenants.suspend", "expiresAt": "...", "resolvedBy": "owner@pragmatic-tech.ai", "reason": "not now" } }

// conflict (exit 6) — e.g. a redeem of an already-used approval
{ "kind": "conflict", "console": "platform", "requestedAction": "platform.tenants.suspend", "local": false, "reason": "used", "status": 409, "consoleUrl": "https://admin.pragmatic-tech.ai" }
```

On a queued result, `approve` is where the owner approves it: the approval's console `link` (a console on shared
0.39+), or — from an **older console** that sends no link — the console URL plus the approval id
(`https://admin.pragmatic-tech.ai (Approvals section, approval ap_7f3a)`). It never reads `undefined`. `next` stays the
exact re-run command, so it can be copied as-is. The link is **shown, never fetched**: it carries no authority; the
owner opens it in their own browser and signs in as themselves.

The `serverAction` field carries the id the server named for the request (in a 403, a 202, or an approval). It equals
`requestedAction` unless the server resolved a **variant** — a payload-discriminated action, e.g. `ledger.admin.invite`
resolving to `ledger.admin.bind-subject`. Both ids are always reported and the client never alters the body to "fix"
it. (On a local `None` refusal there is no server call, so `serverAction` mirrors the requested id.)

## Exit codes

| Code | Meaning |
|---|---|
| 0 | executed (or, for `approvals`, listed) |
| 2 | refused (a `None` action, or the server's 403) |
| 3 | queued (a 202 — a human must approve) |
| 4 | approval refused by the human |
| 5 | approval (or its ticket) expired |
| 6 | conflict (a redeem that could not apply) |
| 64 | usage — a bad argument or config (`EX_USAGE`) |
| 77 | auth — the bearer was rejected (`EX_NOPERM`); for `approvals`, on a single named console |
| 1 | any other error (for `approvals` on a single named console: it could not be listed) |

## The not-present flow (queued → approve → redeem)

1. Run the action. A `Supervised` action returns **queued** (exit 3) with an `approval.id`, an `approve` link and a
   `next` command.
2. The owner opens the `approve` link (or the console's **Approvals** section at `consoleUrl`, from an older console),
   signs in as themselves and approves (or refuses) it — the approval is bound to the human's identity, never the
   agent's.
3. Re-run exactly the `next` command: the same body and params with `--approval <id>`. It redeems **once** and
   executes. A second redeem gets a `conflict` with reason `used` — never a second execution.

## The in-chat flow (`--wait`)

Add `--wait` (optionally `--timeout <seconds>`, default 900). The command queues, polls the approval until a human
resolves it, and — on approval — redeems the **identical** request automatically, so the whole supervised step is one
command. On timeout it returns **queued** (exit 3) with the `next` command, so you can redeem later.

## Reading the catalogue and an approval

```
pragmatic-act platform actions            # every action, with its ceiling and your effective level
pragmatic-act platform actions tenants    # filter by a substring of the action id
pragmatic-act platform approval ap_7f3a   # one approval's current view (never its preview)
pragmatic-act platform approvals          # your own approvals on one console
pragmatic-act approvals --status pending  # your own pending approvals on every console
```

The catalogue is always the console's own `GET /api/automation/actions` — there is no client-side copy to drift.

## Your own approvals (`approvals`, ping on return)

`approvals` reads each console's `GET /api/automation/approvals[?status=<s>]`, which answers the coordinator's
service identity with **only the approvals it submitted** (at most 200, newest first); every console is read
concurrently. `--status` is one of `pending`, `approved`, `refused`, `used`, `expired` — anything else is exit 64
before any console call. It prints:

```jsonc
{ "console": "platform",   // only when one console was named
  "approvals": [{ "console": "platform", "id": "ap_7f3a", "status": "approved", "action": "platform.tenants.suspend", "submittedAt": "...", "expiresAt": "...",
                  "resolvedBy": "owner@pragmatic-tech.ai", "resolvedAt": "...", "ticketExpiresAt": "...", "link": "https://admin.pragmatic-tech.ai/approvals/ap_7f3a" }],
  "errors": [] }
```

**Mixed fleets.** A console still on shared 0.38 answers 403 to a service identity on this list, and an unreachable
console fails to connect; each becomes one `errors` entry `{ console, error }` (the error's name and message only) and
never hides the other consoles. Across every console that is still exit 0; on a single named console nothing could be
listed, so it exits 77 for a rejected bearer and 1 otherwise, still printing the document.

This is the **ping on return**: at the start of a session the coordinator lists its approvals and tells the owner which
were resolved (approved, refused, expired) or are still pending, with their links. Nothing is persisted client-side —
the console's list with its `submittedAt` / `resolvedAt` timestamps is the record.

## What is never printed or stored

The KMS private key never leaves KMS; the SA key file, the Google access token, the client assertion, the realm
service token and the request body never appear in stdout, stderr, a log or an error message. The approval `preview`
(which may hold redacted Sensitive data) is never kept or printed by the client — not by `approval`, not by
`approvals`. The approval link is printed but never fetched.
