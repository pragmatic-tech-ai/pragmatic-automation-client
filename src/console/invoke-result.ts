/**
 * The structured outcome of a console call. `Refused` is true only for the server's 403 `automation_forbidden` ceiling
 * refusal — a *result*, not an error — carrying the action id and the ceiling the server reported, so the caller can
 * point the owner at the console without the client ever deciding allow/deny. A 2xx is an un-refused result with the
 * body surfaced. (Auth and other failures are thrown errors, never an InvokeResult.)
 */
export class InvokeResult
{
    private static readonly ActionField = 'action'
    private static readonly CeilingField = 'ceiling'

    private constructor(
        public readonly Status: number,
        public readonly Refused: boolean,
        public readonly ActionId: string | undefined,
        public readonly Ceiling: string | undefined,
        public readonly Body: unknown)
    {
        Object.freeze(this)
    }

    /** A successful (2xx) call: not refused, the parsed body surfaced. */
    public static Ok(status: number, body: unknown): InvokeResult
    {
        return new InvokeResult(status, false, undefined, undefined, body)
    }

    /** A 403 `automation_forbidden` refusal: the action id and ceiling read from the body, the body surfaced verbatim. */
    public static RefusedBy(status: number, body: unknown): InvokeResult
    {
        const R = InvokeResult
        const fields = body !== null && typeof body === 'object' ? body as Record<string, unknown> : {}
        const action = typeof fields[R.ActionField] === 'string' ? fields[R.ActionField] as string : undefined
        const ceiling = typeof fields[R.CeilingField] === 'string' ? fields[R.CeilingField] as string : undefined
        return new InvokeResult(status, true, action, ceiling, body)
    }
}
