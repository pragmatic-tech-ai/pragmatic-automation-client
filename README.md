# pragmatic-automation-client

The coordinator's **`act` core** and the **`pragmatic-act` CLI** (agentic-identities Lanes B3 + D).

The core:

1. mints a **KMS-signed `private_key_jwt`** client assertion (GCP Cloud KMS `asymmetricSign`, EC P-256 / ES256 — the
   private key never leaves KMS);
2. exchanges it at the realm token endpoint (`client_credentials` grant) for a service `at+jwt`, caching per resource;
3. resolves the action in the console's own catalogue, drives the server's gate, and returns a structured result:
   **executed**, **refused-and-pointed**, **queued** (a 202, never success), **approval-refused/expired**, or
   **conflict**. It short-circuits only in the restrictive direction — a `None` action is refused locally with no call.

Enforcement stays **server-side** (the console's catalogue + ceiling + approval gate). This client never decides
allow/deny and never widens authority: a `403 automation_forbidden` comes back as a *refused* result (relayed verbatim,
no retry); a 202 is *queued*; a 401 or other failure is a thrown error. A queued request and its redeem send
byte-identical bodies, so the server's digest matches.

The **`pragmatic-act` CLI** (`bin`) is a thin face over the core — usable by the coordinator, a human operator or CI.
Its guide, config, grammar, outcome JSON and exit codes are in [`docs/pragmatic-act.md`](docs/pragmatic-act.md). The
MCP adapter (Lane E) will be a second thin face over the same core.

## Public surface

**Core:** `AutomationClient` (facade), `KmsEcSigner` + `KmsSettings` (real signer), `LocalEcSigner` (test signer),
`IEcSigner`, `RealmTokenClient`, `ConsoleClient` (+ `ConsoleAuthError`, `ConsoleCallError`), `InvokeResult` /
`InvokeKind` / `QueuedApproval`, `EcdsaSignature`, `FetchHttpTransport` / `IHttpTransport`, `HttpResponse`.

**`act`:** `ActConfig` (+ `ActConfigError`, `ConsoleProfile`, `ConsoleKind`), `OidcDiscovery`, `ActionCatalogue` /
`CatalogueAction` / `AutomationLevel`, `ActionRequest`, `ActUsageError`, `ApprovalWatcher` / `ApprovalView` /
`ApprovalState`, `ActRunner` (the one core), `ActOutcome` / `OutcomeKind`, and the CLI face `ActCli` / `ExitCode`.

## Develop

```
npm install            # .npmrc reads ${CI_TOKEN}
npm run build          # tsc -> dist/
npm test               # tsx --test "src/**/*.test.ts"
npm run typecheck
```

The live-stack proof (real KMS + deployed realm/console) is a manual, owner-run procedure, not CI — see
[`docs/live-smoke.md`](docs/live-smoke.md).
