/** The structured verdict of a group-approval operation (queue, status or redeem). One honest case per server outcome;
 *  the CLI and MCP map these. A queued group is never a success — it waits for one human approval. */
export enum GroupOutcomeKind
{
    /** The group was frozen and queued; one human approval governs the whole set. */
    Queued = 'queued',
    /** The server refused to freeze the group (an item outside its own ceiling, the kill switch, an empty set). */
    Refused = 'refused',
    /** The server executed the approved group; the per-item report is carried. */
    Executed = 'executed',
    /** The redeem conflicted (unknown, not this principal's, digest mismatch, not approved, expired, already used). */
    Conflict = 'conflict',
    /** The console refused the request itself (the automation ceiling wall) — e.g. a human tried to queue or redeem. */
    RefusedByServer = 'refused-by-server',
    /** The group's current status, read back (pending / approved / refused / used / expired). */
    Status = 'status',
}

/** The lean projection of the queued or read-back group a caller is shown. */
export interface GroupSummary
{
    Id: string
    Status: string
    Count: number
    ExpiresAt: string | undefined
    Link: string | undefined
}

/**
 * The structured result of one group operation: the console and its url, the verdict, and whichever of the queued/read
 * group summary, the refusal detail, the execution report or the conflict reason applies. `ToJson` is the stable,
 * camelCase projection the CLI prints and the MCP adapter returns; it omits undefined values. Nothing here is ever
 * treated as executed unless the server executed it, and a queued group is reported as queued, never as done.
 */
export class GroupOutcome
{
    private static readonly KindField = 'kind'
    private static readonly ConsoleField = 'console'
    private static readonly ConsoleUrlField = 'consoleUrl'
    private static readonly GroupField = 'group'
    private static readonly ReportField = 'report'
    private static readonly ReasonField = 'reason'
    private static readonly IndexField = 'index'
    private static readonly ActionField = 'action'
    private static readonly CeilingField = 'ceiling'
    private static readonly StatusField = 'status'
    private static readonly ApproveField = 'approve'
    private static readonly IdField = 'id'
    private static readonly CountField = 'count'
    private static readonly ExpiresAtField = 'expiresAt'
    private static readonly LinkField = 'link'

    private constructor(
        public readonly Kind: GroupOutcomeKind,
        public readonly Console: string,
        public readonly ConsoleUrl: string,
        public readonly Summary: GroupSummary | undefined,
        public readonly Report: unknown,
        public readonly Reason: string | undefined,
        public readonly Index: number | undefined,
        public readonly Action: string | undefined,
        public readonly Ceiling: string | undefined,
        public readonly HttpStatus: number | undefined)
    {
        Object.freeze(this)
    }

    public static Queued(console: string, consoleUrl: string, summary: GroupSummary): GroupOutcome
    {
        return new GroupOutcome(GroupOutcomeKind.Queued, console, consoleUrl, summary, undefined, undefined, undefined, undefined, undefined, undefined)
    }

    public static Status(console: string, consoleUrl: string, summary: GroupSummary): GroupOutcome
    {
        return new GroupOutcome(GroupOutcomeKind.Status, console, consoleUrl, summary, undefined, undefined, undefined, undefined, undefined, undefined)
    }

    public static Executed(console: string, consoleUrl: string, report: unknown): GroupOutcome
    {
        return new GroupOutcome(GroupOutcomeKind.Executed, console, consoleUrl, undefined, report, undefined, undefined, undefined, undefined, undefined)
    }

    public static Refused(console: string, consoleUrl: string, reason: string | undefined, index: number | undefined, action: string | undefined, ceiling: string | undefined): GroupOutcome
    {
        return new GroupOutcome(GroupOutcomeKind.Refused, console, consoleUrl, undefined, undefined, reason, index, action, ceiling, undefined)
    }

    public static Conflict(console: string, consoleUrl: string, reason: string | undefined, status: number): GroupOutcome
    {
        return new GroupOutcome(GroupOutcomeKind.Conflict, console, consoleUrl, undefined, undefined, reason, undefined, undefined, undefined, status)
    }

    public static RefusedByServer(console: string, consoleUrl: string, reason: string | undefined, action: string | undefined, ceiling: string | undefined, status: number): GroupOutcome
    {
        return new GroupOutcome(GroupOutcomeKind.RefusedByServer, console, consoleUrl, undefined, undefined, reason, undefined, action, ceiling, status)
    }

    /** Where the owner approves the queued group: the server link when present, else the console url. Text for the
     *  human — the client never fetches it. */
    public ApproveAt(): string | undefined
    {
        if (this.Summary === undefined || this.Kind !== GroupOutcomeKind.Queued)
        {
            return undefined
        }
        return this.Summary.Link ?? this.ConsoleUrl
    }

    public ToJson(): Record<string, unknown>
    {
        const O = GroupOutcome
        const json: Record<string, unknown> = {
            [O.KindField]: this.Kind,
            [O.ConsoleField]: this.Console,
            [O.ConsoleUrlField]: this.ConsoleUrl,
        }
        if (this.Summary !== undefined)
        {
            json[O.GroupField] = O.SummaryJson(this.Summary)
        }
        if (this.Report !== undefined)
        {
            json[O.ReportField] = this.Report
        }
        if (this.Reason !== undefined)
        {
            json[O.ReasonField] = this.Reason
        }
        if (this.Index !== undefined)
        {
            json[O.IndexField] = this.Index
        }
        if (this.Action !== undefined)
        {
            json[O.ActionField] = this.Action
        }
        if (this.Ceiling !== undefined)
        {
            json[O.CeilingField] = this.Ceiling
        }
        if (this.HttpStatus !== undefined)
        {
            json[O.StatusField] = this.HttpStatus
        }
        const approveAt = this.ApproveAt()
        if (approveAt !== undefined)
        {
            json[O.ApproveField] = approveAt
        }
        return json
    }

    /** The lean summary from a server group view `{ id, status, count, expiresAt, link? }`. */
    public static SummaryFrom(body: unknown): GroupSummary | undefined
    {
        const O = GroupOutcome
        const view = O.GroupViewOf(body)
        if (view === undefined)
        {
            return undefined
        }
        const id = view[O.IdField]
        const status = view[O.StatusField]
        if (typeof id !== 'string' || typeof status !== 'string')
        {
            return undefined
        }
        const count = view[O.CountField]
        const expiresAt = view[O.ExpiresAtField]
        const link = view[O.LinkField]
        return {
            Id: id,
            Status: status,
            Count: typeof count === 'number' ? count : 0,
            ExpiresAt: typeof expiresAt === 'string' ? expiresAt : undefined,
            Link: typeof link === 'string' ? link : undefined,
        }
    }

    /** A queue answer carries the view under `group`; a status read is the view itself. */
    private static GroupViewOf(body: unknown): Record<string, unknown> | undefined
    {
        const O = GroupOutcome
        if (body === null || typeof body !== 'object')
        {
            return undefined
        }
        const record = body as Record<string, unknown>
        const wrapped = record[O.GroupField]
        if (wrapped !== null && typeof wrapped === 'object')
        {
            return wrapped as Record<string, unknown>
        }
        return record
    }

    private static SummaryJson(summary: GroupSummary): Record<string, unknown>
    {
        const O = GroupOutcome
        const json: Record<string, unknown> = {
            [O.IdField]: summary.Id,
            [O.StatusField]: summary.Status,
            [O.CountField]: summary.Count,
        }
        if (summary.ExpiresAt !== undefined)
        {
            json[O.ExpiresAtField] = summary.ExpiresAt
        }
        if (summary.Link !== undefined)
        {
            json[O.LinkField] = summary.Link
        }
        return json
    }
}
