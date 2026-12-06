# `pragmatic-act-mcp` — the coordinator's hands, over MCP

`pragmatic-act-mcp` is a **stdio MCP server** (bin `pragmatic-act-mcp`) that lets an MCP client such as Claude Code
act on a Pragmatic console as the coordinator's realm service identity (`agent:coordinator`). It is a thin face over
the **same `act` core** as the [`pragmatic-act` CLI](pragmatic-act.md): MCP is discovery + invoke, and only the core
holds the KMS identity (design §14). **Enforcement stays on the server** (the console's catalogue + ceiling + approval
gate); the adapter cannot widen authority, and it holds no ceiling, gate, approval or HTTP logic of its own.

## Register it in Claude Code

```
claude mcp add pragmatic-act -- pragmatic-act-mcp
```

or the equivalent `.mcp.json` entry:

```json
{
  "mcpServers": {
    "pragmatic-act": {
      "command": "pragmatic-act-mcp",
      "args": [],
      "env": { "PRAGMATIC_ACT_CONFIG": "C:/Users/me/.pragmatic/act.json" }
    }
  }
}
```

It reads the **same `act.json`** as the CLI (see [`pragmatic-act.md`](pragmatic-act.md#configure)): the path is
`PRAGMATIC_ACT_CONFIG`, else `<home>/.pragmatic/act.json`. The file holds no secret — only the path to the GCP
service-account key that authorizes the KMS signing call. A missing or invalid config is reported on stderr and the
process exits **64** before any transport is opened.

## Lifecycle

The server is a **child process of the client (Claude Code) session**, spawned on the coordinator's own machine — mesh
node `dev` — so it reaches mesh-only consoles such as platform admin exactly as the CLI does. It lives exactly as long
as that client session. It opens **no listening port** and keeps **no state across sessions**.

## The three tools

Every tool returns its document as pretty-printed JSON text and as `structuredContent`. A failure is an `isError`
result whose text is only the error's name and message; a tool never throws into the protocol.

### `list_actions` — discovery

Discovery keeps the catalogue out of the tool list (it is read from each console on demand, never copied client-side).

- Input: `{ query?: string, console?: string }` — `query` is a substring of the action id; `console` limits to one.
- Result:

```jsonc
{
  "consoles": [{ "name": "platform", "kind": "platform", "consoleUrl": "https://admin.pragmatic-tech.ai" }],
  "actions": [{ "console": "platform", "action": "platform.tenants.suspend", "method": "POST", "pattern": "/api/tenants/:id/suspend", "ceiling": "supervised", "level": "supervised" }],
  "errors": [{ "console": "ledger", "error": "..." }]
}
```

One unreachable console is reported in `errors`; the others still list.

### `invoke` — act

- Input: `{ console: string, action: string, params?: { [name]: string }, body?: object | array, approval_id?: string }`.
  `params` fill the route's `:name` segments; `approval_id` redeems a previously queued request.
- Result: the structured `ActOutcome` JSON — the same document the CLI prints:
  `kind`, `console`, `requestedAction`, `serverAction?`, `ceiling?`, `reason?`, `status?`, `local`, `consoleUrl`,
  `approval?`, and `body?` (the executed response body).

`kind` is one of:

| `kind` | Meaning |
|---|---|
| `executed` | The server ran it (an **Autonomous** action). `body` carries the response. |
| `refused` | Below the ceiling or disabled. A **None** action is refused locally (`local: true`, no console call); the server's 403 is relayed verbatim. |
| `queued` | A **Supervised** action: the server answered 202 and a human must approve. **Never a success.** Carries `approval` and `next`. |
| `approval-refused` | A human declined the approval. |
| `approval-expired` | The approval (or its ticket) lapsed. |
| `conflict` | A redeem that could not apply, e.g. the approval was already used (`reason: "used"`) or no longer matches the request. |

A queued result also carries a `next` string — the re-invoke hint, e.g. `When approved, call invoke again with the same
console, action, params and body, plus approval_id 'ap_7f3a'. Check with get_approval.` `Wait` is always off: the MCP
adapter never blocks waiting for a human.

### `get_approval` — read one approval

- Input: `{ console: string, approval_id: string }`.
- Result: the approval view — `id`, `status` (`pending` | `approved` | `refused` | `used` | `expired`), `action`,
  `expiresAt`, and when present `resolvedBy`, `reason`, `ticketExpiresAt`. It **never** includes the approval
  `preview` (which may hold redacted Sensitive data).

## The not-present flow (queued → approve → redeem)

1. `invoke` a Supervised action. It returns `queued` with `approval.id` and a `next` hint. Nothing has executed.
2. A human opens the console's **Approvals** section (`consoleUrl`) and approves or refuses it — the approval is bound
   to the human's identity, never the agent's. `get_approval` shows its current status.
3. `invoke` **again** with the **same** console, action, params and body, plus `approval_id`. It redeems **once** and
   returns `executed`. A second redeem returns `conflict` with reason `used` — never a second execution.

## The canonical-body guarantee

Request bodies are frozen to **canonical JSON** (keys sorted recursively) before they are sent. A model that re-sends
the queued body with its keys reordered therefore still produces byte-identical bytes, the server's digest matches,
and the redeem is not wasted.

## Lane F boundary

The owner-bound **approve-from-chat** gesture and notifications are **Lane F** — they are not in this adapter. Here,
redeeming is the explicit second `invoke` with `approval_id`, after a human has approved in the console.

## What is never printed or stored

stdout is the JSON-RPC channel and nothing else writes to it. Diagnostics go to stderr as error name + message only.
The KMS private key never leaves KMS; the service token, client assertion, Google access token, SA key and request
body never appear in a tool error, stderr or a log, and the approval `preview` is never returned.
