import type { ApprovalView } from './approval-watcher.js'

/** The structured verdict of an `act` invocation. One honest case per server outcome; the CLI and MCP map these. */
export enum OutcomeKind
{
    Executed = 'executed',
    Queued = 'queued',
    Refused = 'refused',
    ApprovalRefused = 'approval-refused',
    ApprovalExpired = 'approval-expired',
    Conflict = 'conflict',
}

/**
 * The structured result of one `act` invocation: which verdict (`Kind`), the console and the requested action, the id
 * the server resolved and named (variant) on a 403/202/approval, the ceiling/reason/status it reported, the pending or
 * resolved approval, the executed response body, the human console link, and whether it was refused locally without a
 * call. `ToJson` is the stable, camelCase projection the CLI prints and the MCP adapter returns; it omits undefined
 * values. Nothing here is ever treated as executed unless the server executed it.
 */
export class ActOutcome
{
    private static readonly KindField = 'kind'
    private static readonly ConsoleField = 'console'
    private static readonly RequestedActionField = 'requestedAction'
    private static readonly ServerActionField = 'serverAction'
    private static readonly CeilingField = 'ceiling'
    private static readonly ReasonField = 'reason'
    private static readonly StatusField = 'status'
    private static readonly LocalField = 'local'
    private static readonly ApprovalField = 'approval'
    private static readonly BodyField = 'body'
    private static readonly ConsoleUrlField = 'consoleUrl'
    private static readonly FallbackInfix = ' (Approvals section, approval '
    private static readonly FallbackSuffix = ')'

    private constructor(
        public readonly Kind: OutcomeKind,
        public readonly Console: string,
        public readonly ConsoleUrl: string,
        public readonly RequestedAction: string,
        public readonly Local: boolean,
        public readonly ServerAction: string | undefined,
        public readonly Ceiling: string | undefined,
        public readonly Reason: string | undefined,
        public readonly Status: number | undefined,
        public readonly Approval: ApprovalView | undefined,
        public readonly Body: unknown)
    {
        Object.freeze(this)
    }

    /** The server executed the action (2xx); the response body is surfaced. */
    public static Executed(console: string, consoleUrl: string, requestedAction: string, status: number, body: unknown): ActOutcome
    {
        return new ActOutcome(OutcomeKind.Executed, console, consoleUrl, requestedAction, false, undefined, undefined, undefined, status, undefined, body)
    }

    /** Refused locally because the level is `None` and no approval id was supplied — no console call was made. */
    public static RefusedLocal(console: string, consoleUrl: string, requestedAction: string, ceiling: string, reason: string): ActOutcome
    {
        return new ActOutcome(OutcomeKind.Refused, console, consoleUrl, requestedAction, true, requestedAction, ceiling, reason, undefined, undefined, undefined)
    }

    /** Refused by the server (403 automation_forbidden): the server's action, ceiling and reason are relayed. */
    public static RefusedByServer(console: string, consoleUrl: string, requestedAction: string, serverAction: string | undefined, ceiling: string | undefined, reason: string | undefined, status: number): ActOutcome
    {
        return new ActOutcome(OutcomeKind.Refused, console, consoleUrl, requestedAction, false, serverAction, ceiling, reason, status, undefined, undefined)
    }

    /** Queued for a human (202, or a timed-out wait): the pending approval is carried. */
    public static Queued(console: string, consoleUrl: string, requestedAction: string, approval: ApprovalView, status: number | undefined): ActOutcome
    {
        return new ActOutcome(OutcomeKind.Queued, console, consoleUrl, requestedAction, false, approval.ActionId, undefined, undefined, status, approval, undefined)
    }

    /** A human refused the queued approval. */
    public static ApprovalRefused(console: string, consoleUrl: string, requestedAction: string, approval: ApprovalView): ActOutcome
    {
        return new ActOutcome(OutcomeKind.ApprovalRefused, console, consoleUrl, requestedAction, false, approval.ActionId, undefined, approval.Reason, undefined, approval, undefined)
    }

    /** The queued approval (or its ticket) expired before it was resolved and redeemed. */
    public static ApprovalExpired(console: string, consoleUrl: string, requestedAction: string, approval: ApprovalView): ActOutcome
    {
        return new ActOutcome(OutcomeKind.ApprovalExpired, console, consoleUrl, requestedAction, false, approval.ActionId, undefined, undefined, undefined, approval, undefined)
    }

    /** A redeem conflict (409 approval_conflict, or a ticket already used mid-wait): the reason is relayed. */
    public static Conflict(console: string, consoleUrl: string, requestedAction: string, reason: string | undefined, status: number | undefined): ActOutcome
    {
        return new ActOutcome(OutcomeKind.Conflict, console, consoleUrl, requestedAction, false, undefined, undefined, reason, status, undefined, undefined)
    }

    /**
     * Where the owner approves the carried approval: the console's `link` when the server sent one (shared 0.39+), else
     * the console URL plus the approval id (an older console). Undefined when there is no approval. It is text for the
     * human — the client never fetches it.
     */
    public ApproveAt(): string | undefined
    {
        const O = ActOutcome
        if (this.Approval === undefined)
        {
            return undefined
        }
        return this.Approval.Link ?? this.ConsoleUrl + O.FallbackInfix + this.Approval.Id + O.FallbackSuffix
    }

    /** The stable camelCase document, with undefined members omitted. */
    public ToJson(): Record<string, unknown>
    {
        const O = ActOutcome
        const json: Record<string, unknown> = {
            [O.KindField]: this.Kind,
            [O.ConsoleField]: this.Console,
            [O.RequestedActionField]: this.RequestedAction,
            [O.LocalField]: this.Local,
            [O.ConsoleUrlField]: this.ConsoleUrl,
        }
        if (this.ServerAction !== undefined)
        {
            json[O.ServerActionField] = this.ServerAction
        }
        if (this.Ceiling !== undefined)
        {
            json[O.CeilingField] = this.Ceiling
        }
        if (this.Reason !== undefined)
        {
            json[O.ReasonField] = this.Reason
        }
        if (this.Status !== undefined)
        {
            json[O.StatusField] = this.Status
        }
        if (this.Approval !== undefined)
        {
            json[O.ApprovalField] = this.Approval.ToJson()
        }
        if (this.Body !== undefined)
        {
            json[O.BodyField] = this.Body
        }
        return json
    }
}
