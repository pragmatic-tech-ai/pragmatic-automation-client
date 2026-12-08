import { ActUsageError } from './act-usage-error.js'

/** The lifecycle state of an approval, as the server reports it. `Expired` is the server's derived terminal state. */
export enum ApprovalState
{
    Pending = 'pending',
    Approved = 'approved',
    Refused = 'refused',
    Used = 'used',
    Expired = 'expired',
}

/** The one home of the five approval states as a set: membership, and parsing a caller-supplied status filter. */
export class ApprovalStates
{
    public static readonly All: readonly ApprovalState[] = Object.values(ApprovalState)
    private static readonly BadState = 'ApprovalStates: status must be one of '
    private static readonly ListSeparator = ', '
    private static readonly GotSeparator = '; got: '

    /** True when `raw` is exactly one of the five states. */
    public static Is(raw: unknown): raw is ApprovalState
    {
        return (ApprovalStates.All as readonly unknown[]).includes(raw)
    }

    /** `raw` as a state, or an `ActUsageError` (a caller mistake, refused before any console call). */
    public static Parse(raw: string): ApprovalState
    {
        const A = ApprovalStates
        if (!A.Is(raw))
        {
            throw new ActUsageError(A.BadState + A.All.join(A.ListSeparator) + A.GotSeparator + raw)
        }
        return raw
    }
}

/**
 * The lean client projection of an approval, parsed from `GET /api/automation/approvals/:id` (or one entry of the own
 * list). It keeps only what the core needs — id, state, the action, the lifetimes and timestamps (submitted / resolved,
 * so a session can tell what changed since it last checked), the resolution and the console `link`
 * the owner opens to approve it (absent from an older console; shown, never fetched) — and deliberately drops
 * `preview`: the client never needs it, and it may carry redacted Sensitive data. An unknown status is refused.
 */
export class ApprovalView
{
    private static readonly IdField = 'id'
    private static readonly StatusField = 'status'
    private static readonly ActionField = 'action'
    private static readonly ExpiresAtField = 'expiresAt'
    private static readonly ResolvedByField = 'resolvedBy'
    private static readonly ReasonField = 'reason'
    private static readonly TicketExpiresAtField = 'ticketExpiresAt'
    private static readonly LinkField = 'link'
    private static readonly SubmittedAtField = 'submittedAt'
    private static readonly ResolvedAtField = 'resolvedAt'
    private static readonly Malformed = 'ApprovalView: malformed approval document'
    private static readonly BadStatus = 'ApprovalView: unknown approval status: '

    public constructor(
        public readonly Id: string,
        public readonly State: ApprovalState,
        public readonly ActionId: string,
        public readonly ExpiresAt: Date,
        public readonly ResolvedBy: string | undefined,
        public readonly Reason: string | undefined,
        public readonly TicketExpiresAt: Date | undefined,
        public readonly Link?: string,
        public readonly SubmittedAt?: Date,
        public readonly ResolvedAt?: Date)
    {
        Object.freeze(this)
    }

    /** Parse the approval view, refusing an unknown status or an absent / unparseable timestamp. `preview` is intentionally ignored. */
    public static FromBody(body: unknown): ApprovalView
    {
        const V = ApprovalView
        const fields = body !== null && typeof body === 'object' ? body as Record<string, unknown> : undefined
        if (fields === undefined)
        {
            throw new Error(V.Malformed)
        }
        const id = V.Str(fields[V.IdField])
        const action = V.Str(fields[V.ActionField])
        const status = fields[V.StatusField]
        if (id === undefined || action === undefined)
        {
            throw new Error(V.Malformed)
        }
        if (!ApprovalStates.Is(status))
        {
            throw new Error(V.BadStatus + String(status))
        }
        return new ApprovalView(
            id,
            status,
            action,
            V.RequiredDate(fields[V.ExpiresAtField]),
            V.Str(fields[V.ResolvedByField]),
            V.Str(fields[V.ReasonField]),
            V.OptionalDate(fields[V.TicketExpiresAtField]),
            V.Str(fields[V.LinkField]),
            V.OptionalDate(fields[V.SubmittedAtField]),
            V.OptionalDate(fields[V.ResolvedAtField]))
    }

    /** The stable camelCase projection for output (the CLI and ActOutcome), omitting undefined values and never carrying preview. */
    public ToJson(): Record<string, unknown>
    {
        const V = ApprovalView
        const json: Record<string, unknown> = {
            [V.IdField]: this.Id,
            [V.StatusField]: this.State,
            [V.ActionField]: this.ActionId,
            [V.ExpiresAtField]: this.ExpiresAt.toISOString(),
        }
        if (this.SubmittedAt !== undefined)
        {
            json[V.SubmittedAtField] = this.SubmittedAt.toISOString()
        }
        if (this.ResolvedBy !== undefined)
        {
            json[V.ResolvedByField] = this.ResolvedBy
        }
        if (this.ResolvedAt !== undefined)
        {
            json[V.ResolvedAtField] = this.ResolvedAt.toISOString()
        }
        if (this.Reason !== undefined)
        {
            json[V.ReasonField] = this.Reason
        }
        if (this.TicketExpiresAt !== undefined)
        {
            json[V.TicketExpiresAtField] = this.TicketExpiresAt.toISOString()
        }
        if (this.Link !== undefined)
        {
            json[V.LinkField] = this.Link
        }
        return json
    }

    private static Str(value: unknown): string | undefined
    {
        return typeof value === 'string' && value.length > 0 ? value : undefined
    }

    /** A timestamp the view cannot do without: absent or unparseable is a malformed document (never a later RangeError). */
    private static RequiredDate(value: unknown): Date
    {
        const date = ApprovalView.OptionalDate(value)
        if (date === undefined)
        {
            throw new Error(ApprovalView.Malformed)
        }
        return date
    }

    /** An optional timestamp: absent is undefined, present-but-unparseable is a malformed document. */
    private static OptionalDate(value: unknown): Date | undefined
    {
        const text = ApprovalView.Str(value)
        if (text === undefined)
        {
            return undefined
        }
        const date = new Date(text)
        if (Number.isNaN(date.getTime()))
        {
            throw new Error(ApprovalView.Malformed)
        }
        return date
    }
}

/**
 * Polls one approval until it leaves `Pending` or the timeout passes, then returns the last view (still `Pending` on
 * timeout). Reads, sleep and the clock are injected, so tests never wait: a perpetual pending stops after
 * `ceil(timeout/poll)` reads — it does not sleep past the deadline.
 */
export class ApprovalWatcher
{
    /** The platform/ledger approvals path; a tenant console passes its own (`/tenant-api/automation/approvals/`). */
    public static readonly DefaultPathPrefix = '/api/automation/approvals/'

    public constructor(
        private readonly read: (path: string) => Promise<unknown>,
        private readonly sleep: (ms: number) => Promise<void>,
        private readonly now: () => Date)
    {
    }

    /** Poll `approvalId` (read under `pathPrefix`) every `pollMs` up to `timeoutMs`; return the resolved view, or the last pending one on timeout. */
    public async Await(approvalId: string, timeoutMs: number, pollMs: number, pathPrefix: string = ApprovalWatcher.DefaultPathPrefix): Promise<ApprovalView>
    {
        const path = pathPrefix + encodeURIComponent(approvalId)
        const start = this.now().getTime()
        while (true)
        {
            const view = ApprovalView.FromBody(await this.read(path))
            if (view.State !== ApprovalState.Pending)
            {
                return view
            }
            if (this.now().getTime() - start + pollMs >= timeoutMs)
            {
                return view
            }
            await this.sleep(pollMs)
        }
    }
}
