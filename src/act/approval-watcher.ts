/** The lifecycle state of an approval, as the server reports it. `Expired` is the server's derived terminal state. */
export enum ApprovalState
{
    Pending = 'pending',
    Approved = 'approved',
    Refused = 'refused',
    Used = 'used',
    Expired = 'expired',
}

/**
 * The lean client projection of an approval, parsed from `GET /api/automation/approvals/:id` (or one entry of the own
 * list). It keeps only what the core needs — id, state, the action, the lifetimes, the resolution and the console `link`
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
        public readonly Link?: string)
    {
        Object.freeze(this)
    }

    /** Parse the approval view, refusing an unknown status. `preview` is intentionally ignored. */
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
        if (!(Object.values(ApprovalState) as string[]).includes(status as string))
        {
            throw new Error(V.BadStatus + String(status))
        }
        const resolvedBy = V.Str(fields[V.ResolvedByField])
        const reason = V.Str(fields[V.ReasonField])
        const ticket = V.Str(fields[V.TicketExpiresAtField])
        return new ApprovalView(
            id,
            status as ApprovalState,
            action,
            new Date(V.Str(fields[V.ExpiresAtField]) ?? ''),
            resolvedBy,
            reason,
            ticket === undefined ? undefined : new Date(ticket),
            V.Str(fields[V.LinkField]))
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
        if (this.ResolvedBy !== undefined)
        {
            json[V.ResolvedByField] = this.ResolvedBy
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
}

/**
 * Polls one approval until it leaves `Pending` or the timeout passes, then returns the last view (still `Pending` on
 * timeout). Reads, sleep and the clock are injected, so tests never wait: a perpetual pending stops after
 * `ceil(timeout/poll)` reads — it does not sleep past the deadline.
 */
export class ApprovalWatcher
{
    private static readonly PathPrefix = '/api/automation/approvals/'

    public constructor(
        private readonly read: (path: string) => Promise<unknown>,
        private readonly sleep: (ms: number) => Promise<void>,
        private readonly now: () => Date)
    {
    }

    /** Poll `approvalId` every `pollMs` up to `timeoutMs`; return the resolved view, or the last pending one on timeout. */
    public async Await(approvalId: string, timeoutMs: number, pollMs: number): Promise<ApprovalView>
    {
        const W = ApprovalWatcher
        const path = W.PathPrefix + encodeURIComponent(approvalId)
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
