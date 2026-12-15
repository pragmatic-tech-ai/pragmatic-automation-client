import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import type { ActRunner } from '../act/act-runner.js'
import { OutcomeKind } from '../act/act-outcome.js'
import { GroupOutcomeKind } from '../act/group-outcome.js'
import type { GroupItemInput } from '../act/group-request.js'
import { ApprovalState } from '../act/approval-watcher.js'
import { ToolResult } from './tool-result.js'

/**
 * The MCP face over the one `ActRunner` core (the same core the CLI drives): a stdio-friendly `McpServer` exposing
 * exactly four tools — `list_actions` (discovery), `invoke` (act, with `Wait` always false so a 202 comes back
 * `queued`, never a success, with a `next` hint showing the owner the console link — the redeem is a later `invoke`
 * with the same arguments plus the returned `approval_id`), `get_approval` (read one approval's status, never its
 * preview) and `list_approvals` (the caller's own approvals across consoles, for the ping on return) — and announcing
 * the `instructions` that tell the model to show the link and to call `list_approvals` at session start. The link is
 * shown, never fetched. This layer holds no ceiling, gate, approval or
 * HTTP logic: it only maps tool arguments to runner calls and the runner's `ActOutcome`/errors to `ToolResult`. Every
 * handler wraps its whole body in try/catch and returns `ToolResult.Error`, so a tool never throws into the protocol.
 */
export class ActMcpServer
{
    // ServerVersion mirrors package.json (0.4.2, kept in step with package.json; the
    // two are bumped together). The constructor signature is fixed at (runner), so the version is a hand-synced
    // constant rather than injected.
    private static readonly ServerName = 'pragmatic-act'
    private static readonly ServerVersion = '0.4.2'

    private static readonly ListActionsTool = 'list_actions'
    private static readonly InvokeTool = 'invoke'
    private static readonly GetApprovalTool = 'get_approval'
    private static readonly ListApprovalsTool = 'list_approvals'
    private static readonly ListTenantsTool = 'list_tenants'
    private static readonly ListHivesTool = 'list_hives'
    private static readonly QueueGroupTool = 'queue_group'
    private static readonly RedeemGroupTool = 'redeem_group'
    private static readonly GetGroupTool = 'get_group'
    private static readonly TenantsPath = '/api/tenants'
    private static readonly HivesPath = '/api/hives'
    private static readonly TenantsField = 'tenants'
    private static readonly HivesField = 'hives'

    /** The server `instructions` every MCP client receives at initialize — the exact Lane F3 text. */
    private static readonly Instructions =
        'Pragmatic act: when invoke returns queued, show the owner the approval link (outcome.approval.link) so they can '
        + 'approve it in the console as themselves; never claim a queued action ran. At the start of a session, call '
        + 'list_approvals once and tell the owner which approvals were resolved (approved, refused, expired) or are still '
        + 'pending since you last checked, with their links. To run an approved action, call invoke again with the same '
        + 'arguments plus approval_id.'

    private static readonly ListActionsDescription =
        'Discover the consoles in scope and their catalogued actions (optionally filtered by a substring query and/or a '
        + 'single console). Each action reports its id, HTTP method, route pattern, reviewed ceiling and the level '
        + 'computed for this identity; a console that could not be read is reported under errors rather than hiding the rest.'
    private static readonly InvokeDescription =
        'Invoke a catalogued action on a console as the coordinator identity. The result kind is one of: executed (the '
        + 'server ran it); queued (a human must approve — re-invoke with the returned approval_id to redeem; a queued '
        + 'result is never a success); refused (below the ceiling or disabled — no console call is made when refused '
        + 'locally); conflict (the approval was already used or no longer matches the request); approval-refused or '
        + 'approval-expired (a human declined, or the approval lapsed). The body is frozen to canonical JSON, so a '
        + 'reordered re-send redeems the same approval.'
    private static readonly GetApprovalDescription =
        'Read one approval\'s current status (pending, approved, refused, used or expired) and lifetimes, to decide '
        + 'whether to redeem a queued invoke. The approval preview is never returned.'
    private static readonly ListApprovalsDescription =
        'List this identity\'s own approvals (optionally on one console and/or in one status: pending, approved, refused, '
        + 'used or expired), each with its console, status, action, timestamps and — when the console provides it — the '
        + 'link the owner opens to approve it. Call it once at the start of a session to tell the owner what was resolved '
        + 'or is still pending. A console that could not be listed (e.g. an older console, or one that is unreachable) is '
        + 'reported under errors rather than hiding the rest. The approval preview is never returned.'
    private static readonly ListTenantsDescription =
        'List the tenants on a console (an autonomous read — no approval): each tenant\'s id, client id, display name and '
        + 'owner. Hive placement is read with list_hives (each hive names the tenant it hosts).'
    private static readonly ListHivesDescription =
        'List the hives on a console (an autonomous read — no approval): each hive\'s id, the tenant it hosts and its '
        + 'cluster placement.'
    private static readonly QueueGroupDescription =
        'Queue an ordered group of catalogued actions for ONE human approval (e.g. delete many stale tenants in one '
        + 'approval). Each item is { console-relative action id, params, body }. The server freezes the whole ordered set '
        + 'under one digest; the result is queued (never a success) — show the owner the approval link so they approve the '
        + 'WHOLE group in the console, then call redeem_group. A group is refused if any item is outside its own ceiling '
        + '(a None-ceiling action can never be grouped); a group never elevates anything.'
    private static readonly RedeemGroupDescription =
        'Redeem an approved group once: the server runs every action in it exactly once, in order, and returns a per-item '
        + 'report (which executed, which failed, why). A second redeem, or a group that is not yet approved, is expired, or '
        + 'was already used, comes back as a conflict. Partial failures do not roll back the items that ran.'
    private static readonly GetGroupDescription =
        'Read one group\'s current status (pending, approved, refused, used or expired) and item count, to decide whether '
        + 'to redeem it.'

    private static readonly ConsolesField = 'consoles'
    private static readonly NameField = 'name'
    private static readonly KindField = 'kind'
    private static readonly ConsoleUrlField = 'consoleUrl'
    private static readonly ActionsField = 'actions'
    private static readonly ConsoleField = 'console'
    private static readonly ActionField = 'action'
    private static readonly MethodField = 'method'
    private static readonly PatternField = 'pattern'
    private static readonly CeilingField = 'ceiling'
    private static readonly LevelField = 'level'
    private static readonly ErrorsField = 'errors'
    private static readonly ErrorField = 'error'
    private static readonly NextField = 'next'
    private static readonly ApprovalsField = 'approvals'

    private static readonly EmptyQuery = ''
    private static readonly ApprovePrefix = 'Show the owner where to approve it in the console, as themselves: '
    private static readonly ApproveSuffix = '. '
    private static readonly NextPrefix = 'When approved, call invoke again with the same console, action, params and body, plus approval_id \''
    private static readonly NextSuffix = '\'. Check with get_approval.'
    private static readonly GroupApproveSuffix = ' The owner approves the whole group as one. When approved, call redeem_group with the same console and the returned group id (group.id); check with get_group. A queued group never ran.'

    private static readonly ListActionsInput = { query: z.string().optional(), console: z.string().optional() }
    private static readonly InvokeInput = {
        console: z.string(),
        action: z.string(),
        params: z.record(z.string()).optional(),
        body: z.union([z.record(z.unknown()), z.array(z.unknown())]).optional(),
        approval_id: z.string().optional(),
    }
    private static readonly GetApprovalInput = { console: z.string(), approval_id: z.string() }
    private static readonly ListApprovalsInput = { console: z.string().optional(), status: z.nativeEnum(ApprovalState).optional() }
    private static readonly ConsoleOnlyInput = { console: z.string() }
    private static readonly QueueGroupInput = {
        console: z.string(),
        items: z.array(z.object({
            action: z.string(),
            params: z.record(z.string()).optional(),
            body: z.union([z.record(z.unknown()), z.array(z.unknown())]).optional(),
        })).min(1),
    }
    private static readonly GetGroupInput = { console: z.string(), group_id: z.string() }

    private server: McpServer | undefined

    public constructor(private readonly runner: ActRunner)
    {
    }

    /** The `McpServer` with the four tools and the instructions — built once and reused. */
    public Server(): McpServer
    {
        const C = ActMcpServer
        if (this.server === undefined)
        {
            const server = new McpServer({ name: C.ServerName, version: C.ServerVersion }, { instructions: C.Instructions })
            server.registerTool(
                C.ListActionsTool,
                { description: C.ListActionsDescription, inputSchema: C.ListActionsInput },
                async args => this.ListActions(args.query, args.console))
            server.registerTool(
                C.InvokeTool,
                { description: C.InvokeDescription, inputSchema: C.InvokeInput },
                async args => this.Invoke(args.console, args.action, args.params, args.body, args.approval_id))
            server.registerTool(
                C.GetApprovalTool,
                { description: C.GetApprovalDescription, inputSchema: C.GetApprovalInput },
                async args => this.GetApproval(args.console, args.approval_id))
            server.registerTool(
                C.ListApprovalsTool,
                { description: C.ListApprovalsDescription, inputSchema: C.ListApprovalsInput },
                async args => this.ListApprovals(args.console, args.status))
            server.registerTool(
                C.ListTenantsTool,
                { description: C.ListTenantsDescription, inputSchema: C.ConsoleOnlyInput },
                async args => this.Read(args.console, C.TenantsPath, C.TenantsField))
            server.registerTool(
                C.ListHivesTool,
                { description: C.ListHivesDescription, inputSchema: C.ConsoleOnlyInput },
                async args => this.Read(args.console, C.HivesPath, C.HivesField))
            server.registerTool(
                C.QueueGroupTool,
                { description: C.QueueGroupDescription, inputSchema: C.QueueGroupInput },
                async args => this.QueueGroup(args.console, args.items))
            server.registerTool(
                C.RedeemGroupTool,
                { description: C.RedeemGroupDescription, inputSchema: C.GetGroupInput },
                async args => this.RedeemGroup(args.console, args.group_id))
            server.registerTool(
                C.GetGroupTool,
                { description: C.GetGroupDescription, inputSchema: C.GetGroupInput },
                async args => this.GetGroup(args.console, args.group_id))
            this.server = server
        }
        return this.server
    }

    /** Connect the server to `transport` (stdio in production, an in-memory pair in tests). */
    public async Start(transport: Transport): Promise<void>
    {
        await this.Server().connect(transport)
    }

    private async ListActions(query: string | undefined, console: string | undefined): Promise<CallToolResult>
    {
        const C = ActMcpServer
        try
        {
            const search = await this.runner.Search(query ?? C.EmptyQuery, console)
            return ToolResult.Of({
                [C.ConsolesField]: this.runner.Consoles().filter(p => console === undefined || p.Name === console).map(p => ({ [C.NameField]: p.Name, [C.KindField]: p.Kind, [C.ConsoleUrlField]: p.ConsoleUrl })),
                [C.ActionsField]: search.Actions.map(a => ({
                    [C.ConsoleField]: a.Console,
                    [C.ActionField]: a.Action.ActionId,
                    [C.MethodField]: a.Action.Method,
                    [C.PatternField]: a.Action.Pattern,
                    [C.CeilingField]: a.Action.Ceiling,
                    [C.LevelField]: a.Action.Level,
                })),
                [C.ErrorsField]: search.Errors.map(e => ({ [C.ConsoleField]: e.Console, [C.ErrorField]: e.Error })),
            })
        }
        catch (err)
        {
            return ToolResult.Error(err)
        }
    }

    private async Invoke(console: string, action: string, params: Record<string, string> | undefined, body: unknown, approvalId: string | undefined): Promise<CallToolResult>
    {
        const C = ActMcpServer
        try
        {
            const outcome = await this.runner.InvokeValue(console, action, new Map(Object.entries(params ?? {})), body, { Wait: false, ApprovalId: approvalId })
            const json = outcome.ToJson()
            const approveAt = outcome.ApproveAt()
            if (outcome.Kind === OutcomeKind.Queued && outcome.Approval !== undefined && approveAt !== undefined)
            {
                json[C.NextField] = C.NextMessage(approveAt, outcome.Approval.Id)
            }
            return ToolResult.Of(json)
        }
        catch (err)
        {
            return ToolResult.Error(err)
        }
    }

    private async GetApproval(console: string, approvalId: string): Promise<CallToolResult>
    {
        try
        {
            const view = await this.runner.Approval(console, approvalId)
            return ToolResult.Of(view.ToJson())
        }
        catch (err)
        {
            return ToolResult.Error(err)
        }
    }

    private async ListApprovals(console: string | undefined, status: ApprovalState | undefined): Promise<CallToolResult>
    {
        const C = ActMcpServer
        try
        {
            const listing = await this.runner.Approvals(status, console)
            return ToolResult.Of({
                [C.ApprovalsField]: listing.Approvals.map(a => ({ [C.ConsoleField]: a.Console, ...a.Approval.ToJson() })),
                [C.ErrorsField]: listing.Errors.map(e => ({ [C.ConsoleField]: e.Console, [C.ErrorField]: e.Error })),
            })
        }
        catch (err)
        {
            return ToolResult.Error(err)
        }
    }

    private static NextMessage(approveAt: string, approvalId: string): string
    {
        const C = ActMcpServer
        return C.ApprovePrefix + approveAt + C.ApproveSuffix + C.NextPrefix + approvalId + C.NextSuffix
    }

    private async Read(console: string, path: string, field: string): Promise<CallToolResult>
    {
        try
        {
            return ToolResult.Of({ [ActMcpServer.ConsoleField]: console, [field]: await this.runner.Read(console, path) })
        }
        catch (err)
        {
            return ToolResult.Error(err)
        }
    }

    private async QueueGroup(console: string, items: readonly { action: string; params?: Record<string, string>; body?: unknown }[]): Promise<CallToolResult>
    {
        const C = ActMcpServer
        try
        {
            const inputs: GroupItemInput[] = items.map(item => ({ Action: item.action, Params: new Map(Object.entries(item.params ?? {})), Body: item.body }))
            const outcome = await this.runner.QueueGroup(console, inputs)
            const json = outcome.ToJson()
            const approveAt = outcome.ApproveAt()
            if (outcome.Kind === GroupOutcomeKind.Queued && approveAt !== undefined)
            {
                json[C.NextField] = C.GroupNextMessage(approveAt)
            }
            return ToolResult.Of(json)
        }
        catch (err)
        {
            return ToolResult.Error(err)
        }
    }

    private async RedeemGroup(console: string, groupId: string): Promise<CallToolResult>
    {
        try
        {
            return ToolResult.Of((await this.runner.RedeemGroup(console, groupId)).ToJson())
        }
        catch (err)
        {
            return ToolResult.Error(err)
        }
    }

    private async GetGroup(console: string, groupId: string): Promise<CallToolResult>
    {
        try
        {
            return ToolResult.Of((await this.runner.GroupStatus(console, groupId)).ToJson())
        }
        catch (err)
        {
            return ToolResult.Error(err)
        }
    }

    private static GroupNextMessage(approveAt: string): string
    {
        const C = ActMcpServer
        return C.ApprovePrefix + approveAt + C.GroupApproveSuffix
    }
}
