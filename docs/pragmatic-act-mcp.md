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

## Instructions (announced at initialize)

The server sends these `instructions` to every MCP client, verbatim:

> Pragmatic act: when invoke returns queued, show the owner the approval link (outcome.approval.link) so they can approve it in the console as themselves; never claim a queued action ran. At the start of a session, call list_approvals once and tell the owner which approvals were resolved (approved, refused, expired) or are still pending since you last checked, with their links. To run an approved action, call invoke again with the same arguments plus approval_id.

## The four tools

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

A queued result's `approval` carries `link` — the console link that opens this approval for the owner (from a console
on shared 0.39+). It also carries a `next` string that shows the owner where to approve and how to redeem, e.g.
`Show the owner where to approve it in the console, as themselves: https://admin.pragmatic-tech.ai/approvals/ap_7f3a.
When approved, call invoke again with the same console, action, params and body, plus approval_id 'ap_7f3a'. Check with
get_approval.` An **older console** sends no `link`: the result is still `queued`, `approval` simply has no `link` key,
and `next` points at the console URL plus the approval id instead
(`https://admin.pragmatic-tech.ai (Approvals section, approval ap_7f3a)`) — it never says `undefined`. The link is
**shown, never fetched**: it carries no authority, and the owner opens it in their own browser and signs in as
themselves. `Wait` is always off: the MCP adapter never blocks waiting for a human.

### `get_approval` — read one approval

- Input: `{ console: string, approval_id: string }`.
- Result: the approval view — `id`, `status` (`pending` | `approved` | `refused` | `used` | `expired`), `action`,
  `expiresAt`, and when present `submittedAt`, `resolvedBy`, `resolvedAt`, `reason`, `ticketExpiresAt` and `link`. It
  **never** includes the approval `preview` (which may hold redacted Sensitive data).

### `list_approvals` — this identity's own approvals (ping on return)

- Input: `{ console?: string, status?: "pending" | "approved" | "refused" | "used" | "expired" }`. Any other status is
  an `isError` result before any console call; an unknown console is too.
- It reads each console's `GET /api/automation/approvals[?status=<s>]`, which answers a service principal with **only
  the approvals it submitted** (at most 200, newest first). Every console is read concurrently.
- Result:

```jsonc
{
  "approvals": [
    { "console": "platform", "id": "ap_7f3a", "status": "approved", "action": "platform.tenants.suspend", "submittedAt": "...", "expiresAt": "...",
      "resolvedBy": "owner@pragmatic-tech.ai", "resolvedAt": "...", "ticketExpiresAt": "...", "link": "https://admin.pragmatic-tech.ai/approvals/ap_7f3a" }
  ],
  "errors": [{ "console": "ledger", "error": "ConsoleCallError: ConsoleClient: unexpected console status 403" }]
}
```

**Mixed fleets.** A console still on shared 0.38 answers 403 to a service principal on this list, and an unreachable
console fails to connect; each becomes one `errors` entry (the console name and the error's name + message only) and
never hides the other consoles' approvals. The `preview` is never returned.

## Ping on return

The instructions ask the model to call `list_approvals` **once at the start of a session** and tell the owner which of
its approvals were resolved (approved, refused, expired) or are still pending, with their links — so an approval the
owner gave while the session was away is not forgotten. Nothing is persisted client-side: the console's own list, with
its `submittedAt` / `resolvedAt` timestamps, is the record, and the model compares within the session. An `approved`
approval is run by calling `invoke` again with the same arguments plus `approval_id`; once redeemed it lists as `used`.

## The not-present flow (queued → approve → redeem)

1. `invoke` a Supervised action. It returns `queued` with `approval.id`, `approval.link` and a `next` hint. Nothing has
   executed. The model shows the owner the link.
2. The owner opens the link (or, from an older console, the console's **Approvals** section at `consoleUrl`), signs in
   as themselves and approves or refuses it — the approval is bound to the human's identity, never the agent's.
   `get_approval` shows its current status; a later session's `list_approvals` shows it too.
3. `invoke` **again** with the **same** console, action, params and body, plus `approval_id`. It redeems **once** and
   returns `executed`. A second redeem returns `conflict` with reason `used` — never a second execution.

## The canonical-body guarantee

Request bodies are frozen to **canonical JSON** (keys sorted recursively) before they are sent. A model that re-sends
the queued body with its keys reordered therefore still produces byte-identical bytes, the server's digest matches,
and the redeem is not wasted.

## Approve-from-chat (Lane F)

Approve-from-chat is the **console link**: the adapter hands the owner the link, and the owner approves in the console
as themselves. The adapter never approves anything, never follows the link, and holds no approval authority. The
console's own notification e-mail to the configured recipients is the console's concern (Lane F2), not this adapter's.
Redeeming stays the explicit second `invoke` with `approval_id`, after a human has approved.

## What is never printed or stored

stdout is the JSON-RPC channel and nothing else writes to it. Diagnostics go to stderr as error name + message only.
The KMS private key never leaves KMS; the service token, client assertion, Google access token, SA key and request
body never appear in a tool error, stderr or a log, and the approval `preview` is never returned.
