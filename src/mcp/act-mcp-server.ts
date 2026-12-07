import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import type { ActRunner } from '../act/act-runner.js'
import { OutcomeKind } from '../act/act-outcome.js'
import { ToolResult } from './tool-result.js'

/**
 * The MCP face over the one `ActRunner` core (the same core the CLI drives): a stdio-friendly `McpServer` exposing
 * exactly three tools — `list_actions` (discovery), `invoke` (act, with `Wait` always false so a 202 comes back
 * `queued`, never a success — the redeem is a later `invoke` with the same arguments plus the returned `approval_id`),
 * and `get_approval` (read one approval's status, never its preview). This layer holds no ceiling, gate, approval or
 * HTTP logic: it only maps tool arguments to runner calls and the runner's `ActOutcome`/errors to `ToolResult`. Every
 * handler wraps its whole body in try/catch and returns `ToolResult.Error`, so a tool never throws into the protocol.
 */
export class ActMcpServer
{
    // ServerVersion mirrors package.json (0.3.0, kept in step with package.json; the
    // two are bumped together). The constructor signature is fixed at (runner), so the version is a hand-synced
    // constant rather than injected.
    private static readonly ServerName = 'pragmatic-act'
    private static readonly ServerVersion = '0.3.0'

    private static readonly ListActionsTool = 'list_actions'
    private static readonly InvokeTool = 'invoke'
    private static readonly GetApprovalTool = 'get_approval'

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

    private static readonly EmptyQuery = ''
    private static readonly ApprovePrefix = 'Show the owner where to approve it in the console, as themselves: '
    private static readonly ApproveSuffix = '. '
    private static readonly NextPrefix = 'When approved, call invoke again with the same console, action, params and body, plus approval_id \''
    private static readonly NextSuffix = '\'. Check with get_approval.'

    private static readonly ListActionsInput = { query: z.string().optional(), console: z.string().optional() }
    private static readonly InvokeInput = {
        console: z.string(),
        action: z.string(),
        params: z.record(z.string()).optional(),
        body: z.union([z.record(z.unknown()), z.array(z.unknown())]).optional(),
        approval_id: z.string().optional(),
    }
    private static readonly GetApprovalInput = { console: z.string(), approval_id: z.string() }

    private server: McpServer | undefined

    public constructor(private readonly runner: ActRunner)
    {
    }

    /** The `McpServer` with the three tools registered — built once and reused. */
    public Server(): McpServer
    {
        const C = ActMcpServer
        if (this.server === undefined)
        {
            const server = new McpServer({ name: C.ServerName, version: C.ServerVersion })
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

    private static NextMessage(approveAt: string, approvalId: string): string
    {
        const C = ActMcpServer
        return C.ApprovePrefix + approveAt + C.ApproveSuffix + C.NextPrefix + approvalId + C.NextSuffix
    }
}
