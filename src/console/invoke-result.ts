/** Which of the four server verdicts a console call produced. `Refused` stays a boolean convenience on InvokeResult. */
export enum InvokeKind
{
    Ok = 'ok',
    Queued = 'queued',
    Refused = 'refused',
    Conflict = 'conflict',
}

/**
 * The pending approval a `Supervised` action was queued under (the server's 202 answer), as the lean subset the client
 * is given: id, lifecycle status, the action the server named, when the queue entry expires, and (from shared 0.39) the
 * console link that opens it for the owner — absent from an older console. The link is for the human: the client shows
 * it and never fetches it. The server is the one home of the full approval record; this is only what the 202 carries.
 */
export class QueuedApproval
{
    private static readonly ApprovalField = 'approval'
    private static readonly IdField = 'id'
    private static readonly StatusField = 'status'
    private static readonly ActionField = 'action'
    private static readonly ExpiresAtField = 'expiresAt'
    private static readonly LinkField = 'link'

    public constructor(
        public readonly Id: string,
        public readonly Status: string,
        public readonly ActionId: string | undefined,
        public readonly ExpiresAt: Date,
        public readonly Link?: string)
    {
        Object.freeze(this)
    }

    /** The queued approval read from a 202 body `{ approval: { id, status, action, expiresAt, link? } }`, or undefined when it carries no id or no parseable expiresAt (a malformed 202, which the client turns into a ConsoleCallError). */
    public static FromBody(body: unknown): QueuedApproval | undefined
    {
        const Q = QueuedApproval
        const fields = body !== null && typeof body === 'object' ? body as Record<string, unknown> : {}
        const approval = fields[Q.ApprovalField]
        if (approval === null || typeof approval !== 'object')
        {
            return undefined
        }
        const record = approval as Record<string, unknown>
        const id = record[Q.IdField]
        if (typeof id !== 'string' || id.length === 0)
        {
            return undefined
        }
        const status = typeof record[Q.StatusField] === 'string' ? record[Q.StatusField] as string : ''
        const action = typeof record[Q.ActionField] === 'string' ? record[Q.ActionField] as string : undefined
        const expiresAt = typeof record[Q.ExpiresAtField] === 'string' ? new Date(record[Q.ExpiresAtField] as string) : new Date(NaN)
        if (Number.isNaN(expiresAt.getTime()))
        {
            return undefined
        }
        const link = typeof record[Q.LinkField] === 'string' && (record[Q.LinkField] as string).length > 0 ? record[Q.LinkField] as string : undefined
        return new QueuedApproval(id, status, action, expiresAt, link)
    }
}

/**
 * The structured outcome of a console call — one of the four server verdicts in `Kind`:
 * `Ok` (a 2xx, body surfaced), `Refused` (a 403 `automation_forbidden`, carrying the action, ceiling and reason the
 * server reported), `Queued` (a 202, carrying the pending approval), or `Conflict` (a 409 `approval_conflict`, carrying
 * the reason). Each is a *result*, not an error — the client never decides allow/deny, it only relays the server's
 * verdict. (Auth and other failures are thrown errors, never an InvokeResult.)
 */
export class InvokeResult
{
    private static readonly ActionField = 'action'
    private static readonly CeilingField = 'ceiling'
    private static readonly ReasonField = 'reason'

    private constructor(
        public readonly Status: number,
        public readonly Kind: InvokeKind,
        public readonly ActionId: string | undefined,
        public readonly Ceiling: string | undefined,
        public readonly Reason: string | undefined,
        public readonly Approval: QueuedApproval | undefined,
        public readonly Body: unknown)
    {
        Object.freeze(this)
    }

    /** True only for the 403 ceiling refusal — the B3 surface, now derived from `Kind`. */
    public get Refused(): boolean
    {
        return this.Kind === InvokeKind.Refused
    }

    /** A successful (2xx) call: not refused, the parsed body surfaced. */
    public static Ok(status: number, body: unknown): InvokeResult
    {
        return new InvokeResult(status, InvokeKind.Ok, undefined, undefined, undefined, undefined, body)
    }

    /** A 403 `automation_forbidden` refusal: the action, ceiling and reason read from the body, the body surfaced verbatim. */
    public static RefusedBy(status: number, body: unknown): InvokeResult
    {
        const R = InvokeResult
        const fields = body !== null && typeof body === 'object' ? body as Record<string, unknown> : {}
        const action = typeof fields[R.ActionField] === 'string' ? fields[R.ActionField] as string : undefined
        const ceiling = typeof fields[R.CeilingField] === 'string' ? fields[R.CeilingField] as string : undefined
        const reason = typeof fields[R.ReasonField] === 'string' ? fields[R.ReasonField] as string : undefined
        return new InvokeResult(status, InvokeKind.Refused, action, ceiling, reason, undefined, body)
    }

    /** A 202 queued result: the pending approval parsed from the body (undefined when the body carried no approval id). */
    public static QueuedBy(status: number, body: unknown): InvokeResult
    {
        const approval = QueuedApproval.FromBody(body)
        return new InvokeResult(status, InvokeKind.Queued, approval?.ActionId, undefined, undefined, approval, body)
    }

    /** A 409 `approval_conflict` result: the reason read from the body, the body surfaced verbatim. */
    public static ConflictBy(status: number, body: unknown): InvokeResult
    {
        const R = InvokeResult
        const fields = body !== null && typeof body === 'object' ? body as Record<string, unknown> : {}
        const reason = typeof fields[R.ReasonField] === 'string' ? fields[R.ReasonField] as string : undefined
        return new InvokeResult(status, InvokeKind.Conflict, undefined, undefined, reason, undefined, body)
    }
}
