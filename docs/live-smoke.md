# Live-stack smoke: the one-time real-KMS credential-chain proof

This is the manual, **owner-run** proof that the credential chain works against the real KMS key and the deployed
realm + console. It is **not CI** — the code path it exercises is fully implemented and contract-tested in
`src/**/*.test.ts` (the hermetic fakes mirror B1's assertion verifier and run B2's real `RealmTokenVerifier`). This
procedure confirms the *live* wiring once: real Cloud KMS `asymmetricSign`, the real realm token endpoint, and the real
platform-admin console's ceiling wall.

Run it after the Lane B1 (realm service account) and Lane B2 (console bearer + ceiling) deployments are in place and the
coordinator's public JWK is registered on the realm service account.

## Preconditions

- **KMS key** (spec 2026-11-25 §8): project `pragmatic-ops`, key ring `mvp-ops`, location `europe-west3`, key
  `coordinator-assertion`, a `EC_SIGN_P256_SHA256` key version (e.g. version `1`). The `claude-admin` service account
  holds `roles/cloudkms.signerVerifier` and viewer on that key only.
- **SA key file**: the `claude-admin` key JSON at `$HOME/.secrets/gcp-pragmatic-identity.json` (project `pragmatic-ops`).
  This is the ONLY credential path — never ADC, never `GOOGLE_APPLICATION_CREDENTIALS`.
- **Realm**: the staff realm `pragmatic-001`, issuer `https://pragmatic-001-mbtn-idp.hives.pragmatic-tech.ai/realms/pragmatic-001`, token
  endpoint `<issuer>/protocol/openid-connect/token`. The coordinator service account (`client_id` `coordinator`) is
  enabled and carries the public JWK whose RFC 7638 thumbprint matches the KMS key's public key (`KmsEcSigner.Kid`).
- **Console**: platform admin at `https://admin.pragmatic-tech.ai` (mesh-only — run from mesh node `dev`), resource
  `pragmatic-platform-admin`. One Autonomous-ceiling route and one None-ceiling route to exercise.

The private key never leaves KMS; the SA key, the Google access token, the assertion and the service token are never
printed, logged, or passed as argv.

## What the proof asserts

1. **The Kid matches the registered key.** Construct the signer and confirm its `Kid` equals the thumbprint registered
   on the realm service account. A mismatch means the realm will reject the assertion (`invalid_client`).
2. **An Autonomous action executes** — the console returns 2xx and the realm/console audit names the actor `agent:coordinator`
   (never the owner).
3. **A None action refuses-and-points** — the console returns `403 automation_forbidden`, surfaced as a refused
   `InvokeResult` carrying the action id and `ceiling: 'none'` (no throw, no retry).

## Procedure

Run this ESM script from a checkout with `dist/` built (`npm run build`) or via `tsx`. Fill in the Autonomous and None
paths from the live catalogue. It prints only HTTP status / refusal class — never a token or assertion.

```ts
import { AutomationClient, ConsoleClient, KmsEcSigner, KmsSettings } from '@pragmatic-tech-ai/pragmatic-automation-client'
import { homedir } from 'node:os'
import { join } from 'node:path'

const issuer = 'https://pragmatic-001-mbtn-idp.hives.pragmatic-tech.ai/realms/pragmatic-001'
const tokenEndpoint = issuer + '/protocol/openid-connect/token'
const resource = 'pragmatic-platform-admin'
const consoleBaseUrl = 'https://admin.pragmatic-tech.ai'

const settings = new KmsSettings(
    'pragmatic-ops',
    'europe-west3',
    'mvp-ops',
    'coordinator-assertion',
    '1',
    join(homedir(), '.secrets', 'gcp-pragmatic-identity.json'))

const signer = await KmsEcSigner.Create(settings)
console.log('signer kid:', signer.Kid) // confirm this matches the key registered on the realm service account

const client = new AutomationClient(signer, 'coordinator', issuer, tokenEndpoint, new ConsoleClient(consoleBaseUrl))

// 1) An Autonomous action — expect Refused === false, Status 2xx, audited as agent:coordinator.
const ok = await client.Invoke(resource, 'POST', '<autonomous-route-path>', { /* minimal valid body */ })
console.log('autonomous:', { status: ok.Status, refused: ok.Refused })

// 2) A None action — expect Refused === true, Ceiling 'none', ActionId set; the console link points the owner at it.
const none = await client.Invoke(resource, 'POST', '<none-route-path>', { /* minimal valid body */ })
console.log('none:', { status: none.Status, refused: none.Refused, ceiling: none.Ceiling, action: none.ActionId })
```

### Expected output

```
signer kid: <thumbprint — must equal the registered JWK's kid>
autonomous: { status: 200, refused: false }
none: { status: 403, refused: true, ceiling: 'none', action: '<catalogue action id>' }
```

Then confirm in the console's activity view that the Autonomous action is audited under `agent:coordinator` (never the
owner's email), and that the None action left no mutation.

## If it fails

- `invalid_client` at the token endpoint → the `Kid` is not registered on the service account, the account is disabled,
  or the clock is skewed > 5s. Re-check step 1.
- KMS `asymmetricSign` 403 → the `claude-admin` SA lacks `roles/cloudkms.signerVerifier` on the key (two IAM planes,
  spec §6: this governs *using the key*, not the console action).
- A `ConsoleAuthError` (401) → the realm token's audience is not the console resource, or the console cannot reach the
  realm's discovery/keys. This is a credential failure, not a refusal.

## CLI smoke (`pragmatic-act`, owner-run)

Also manual and owner-run — the CLI paths are contract-tested in `src/cli/tests/act-cli.test.ts` and
`src/tests/act-e2e.test.ts`. This confirms the live wiring of the whole command once, against the deployed platform
console with the real KMS key.

Preconditions as above, plus a config file (see [`pragmatic-act.md`](pragmatic-act.md)) at
`$HOME/.pragmatic/act.json` with a `platform` console pointing at `https://admin.pragmatic-tech.ai`
(`serviceAccountKeyFile` = the `claude-admin` key path). Run from mesh node `dev` (the console is mesh-only). It prints
only the outcome JSON — never a token, assertion or body.

1. **Catalogue.** `pragmatic-act platform actions` prints every platform action with its `ceiling` and the
   coordinator's effective `level`. A non-empty list confirms the token exchange and the catalogue read work live.
2. **An Autonomous action executes.** Pick an `autonomous`-level action from the catalogue and run it with its params;
   expect `"kind": "executed"` and exit 0, audited in the console as `agent:coordinator`.
3. **A None action is refused locally.** Pick a `none`-ceiling action (e.g. an operator password reset) and run it;
   expect `"kind": "refused"`, `"local": true`, `"reason": "ceiling"`, **exit 2**, and **no** console call for it.
4. **A Supervised action queues, then redeems.** Run a `supervised`-level action with `--body-file body.json`; expect
   `"kind": "queued"`, **exit 3**, an `approval.id`, and a `next` command. Approve it in the console's **Approvals**
   section (as the owner), then run the printed `next` (same body + `--approval <id>`); expect `"kind": "executed"`,
   exit 0. Run `next` again; expect `"kind": "conflict"`, `"reason": "used"`, **exit 6** — never a second execution.

Then confirm in the console's activity view that the executed actions are audited under `agent:coordinator`, the
approval resolution under the owner, and that the None action left no mutation.

## MCP smoke (`pragmatic-act-mcp`, owner-run)

Also manual and owner-run, not CI — the tools are contract-tested in `src/mcp/**` and the e2e tests. This confirms the
live wiring of the MCP face once. Preconditions as for the CLI smoke, with the server registered in Claude Code
(`claude mcp add pragmatic-act -- pragmatic-act-mcp`; see [`pragmatic-act-mcp.md`](pragmatic-act-mcp.md)). Run Claude
Code on mesh node `dev` — the server is its child process there, and platform admin is mesh-only. No tool result,
stderr or log prints a token, assertion or request body.

1. **Discovery.** Ask Claude Code to call `list_actions` with `{ "console": "platform" }`; expect the platform actions
   with their `ceiling` and effective `level`, and an empty `errors` list.
2. **An Autonomous action executes.** `invoke` an `autonomous`-level action; expect `"kind": "executed"`, audited in
   the console as `agent:coordinator`.
3. **A Supervised action queues, then redeems.** `invoke` a `supervised`-level action with its params and body; expect
   `"kind": "queued"`, an `approval.id` and a `next` hint. Approve it in the platform console's **Approvals** section
   (as the owner), then `invoke` again with the same console/action/params/body plus `approval_id`; expect
   `"kind": "executed"`. A third `invoke` with the same `approval_id` returns `"kind": "conflict"`, `"reason": "used"`.

Then confirm in the console's activity view that the executed actions are audited under `agent:coordinator` and the
approval resolution under the owner.

## Lane F smoke: approval link and ping on return (owner-run)

Also manual and owner-run, not CI — the link, the own list and the instructions are contract-tested in
`src/act/tests/act-runner.test.ts`, `src/cli/tests/act-cli.test.ts` and `src/mcp/tests/**`. Preconditions as for the
MCP smoke, with the platform console on **shared 0.39+** (an older console still queues, but sends no link and answers
403 on the own list). No output prints a token, assertion, request body or approval preview.

1. **Queue → link.** In a fresh Claude Code session, `invoke` a `supervised`-level action. Expect `"kind": "queued"`,
   an `approval.link`, and the model showing you that link (the server instructions ask it to). Nothing has executed.
2. **Open the link signed out.** Open the link in a browser where you are **not** signed in to the console. Expect the
   console's sign-in; after signing in as yourself you land on that approval (the deep-link return).
3. **Approve → redeem.** Approve it in the console. Back in the session, `invoke` again with the same arguments plus
   `approval_id`; expect `"kind": "executed"`, audited as `agent:coordinator`, the approval resolved under you.
4. **Ping on return.** Start a **new** Claude Code session. Expect the model to call `list_approvals` once at the start
   and report the approval from step 1 as `used`, with its link. (`pragmatic-act platform approvals` shows the same
   from the CLI.)
5. **Mixed fleet (optional).** If a configured console is still on 0.38, `list_approvals` lists the others and
   reports that console under `errors` as `ConsoleCallError: ConsoleClient: unexpected console status 403` — never a
   crash.

## Run record

- **2026-12-07:** the credential chain and the CLI, against platform-admin 0.1.28 with client 0.4.1. Every expectation
  above held:
  - the catalogue returned 49 actions;
  - an autonomous action executed (200);
  - a None action was refused locally (exit 2);
  - a supervised action queued with a link, approved by the owner through the signed-out deep link, then
    `executed`, then `conflict`/`used` (exit 6);
  - the audit names `agent:coordinator`.

  The first attempt found the KMS quota bug fixed in 0.4.1.
- **2026-12-08:** the first tenant console (staff tenant pragmatic-001, tenant-admin 0.1.26). It found the client bug
  fixed in 0.4.2: tenant-admin mounts its automation surface under `/tenant-api/automation`, not `/api/automation`.
  On the 0.4.2 build:
  - the catalogue was read;
  - `tenant.environment.create` (supervised) queued with a link;
  - the owner approved it;
  - the redeem returned 201 and created environment `pragmatic-dev`.

  The realm side needed `pragmatic-tenant-admin` declared as an application of the realm, and the coordinator
  mapped to `pragmatic-tenant-admin:environment-admin`.
