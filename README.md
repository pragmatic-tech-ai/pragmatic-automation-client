# pragmatic-automation-client

The coordinator's credential/transport **core** (agentic-identities Lane B3). It:

1. mints a **KMS-signed `private_key_jwt`** client assertion (GCP Cloud KMS `asymmetricSign`, EC P-256 / ES256 — the
   private key never leaves KMS);
2. exchanges it at the realm token endpoint (`client_credentials` grant) for a service `at+jwt`, caching per resource;
3. calls a console route with that bearer and returns a structured `InvokeResult`.

Enforcement stays **server-side** (the console's ceiling wall). This client never decides allow/deny: a
`403 automation_forbidden` comes back as a *refused* result carrying the action id + ceiling (relayed verbatim, no
throw, no retry); a 401 or other failure is a thrown error.

This is the core only. The `pragmatic-act` CLI (Lane D) and the MCP adapter (Lane E) are thin faces over it and are out
of scope here.

## Public surface

`AutomationClient` (facade), `KmsEcSigner` + `KmsSettings` (real signer), `LocalEcSigner` (test signer), `IEcSigner`,
`RealmTokenClient`, `ConsoleClient` (+ `ConsoleAuthError`, `ConsoleCallError`), `InvokeResult`, `EcdsaSignature`,
`FetchHttpTransport` / `IHttpTransport`, `HttpResponse`.

## Develop

```
npm install            # .npmrc reads ${CI_TOKEN}
npm run build          # tsc -> dist/
npm test               # tsx --test "src/**/*.test.ts"
npm run typecheck
```

The live-stack proof (real KMS + deployed realm/console) is a manual, owner-run procedure, not CI — see
[`docs/live-smoke.md`](docs/live-smoke.md).
