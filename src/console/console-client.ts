import { InvokeResult } from './invoke-result.js'
import { HttpResponse } from '../http/http-response.js'
import { FetchHttpTransport, type IHttpTransport } from '../http/http-transport.js'

/** The bearer was rejected (401): a credential failure, never a ceiling refusal. */
export class ConsoleAuthError extends Error
{
    public constructor(public readonly Status: number)
    {
        super(ConsoleClient.AuthErrorMessage + Status)
        this.name = ConsoleAuthError.name
    }
}

/** The console answered with an unexpected status (not a 2xx/202/403-forbidden/409-conflict, not 401). */
export class ConsoleCallError extends Error
{
    public constructor(public readonly Status: number, public readonly Body: unknown)
    {
        super(ConsoleClient.CallErrorMessage + Status)
        this.name = ConsoleCallError.name
    }
}

/**
 * Calls one console route with a realm service bearer and turns the answer into an `InvokeResult`: a 2xx is `Ok`; a
 * 202 is `Queued` (never success — a malformed 202 without an approval id or a parseable expiresAt is a `ConsoleCallError`); a 403
 * `automation_forbidden` is `Refused`, carrying the action, ceiling and reason; a 409 `approval_conflict` is
 * `Conflict`, carrying the reason; a 401 is a `ConsoleAuthError`; any other status a `ConsoleCallError`. The body is
 * sent as pre-serialised bytes, so a queued request and its redeem are byte-identical. `Get` is the plain read (the
 * catalogue and approval views): 2xx body, or a thrown auth/call error. Enforcement is the server's; this client
 * cannot widen authority.
 */
export class ConsoleClient
{
    public static readonly AuthErrorMessage = 'ConsoleClient: the bearer was rejected with status '
    public static readonly CallErrorMessage = 'ConsoleClient: unexpected console status '
    private static readonly AutomationForbidden = 'automation_forbidden'
    private static readonly ApprovalConflict = 'approval_conflict'
    private static readonly ErrorField = 'error'
    private static readonly ApprovalHeader = 'Pragmatic-Approval'
    private static readonly GetMethod = 'GET'
    private static readonly AcceptedStatus = 202
    private static readonly ForbiddenStatus = 403
    private static readonly ConflictStatus = 409
    private static readonly UnauthorizedStatus = 401
    private static readonly OkLow = 200
    private static readonly OkHigh = 300

    private readonly transport: IHttpTransport

    public constructor(private readonly baseUrl: string, transport?: IHttpTransport)
    {
        this.transport = transport ?? new FetchHttpTransport()
    }

    /** Send `method path` with pre-serialised `body` under `bearer` (and `Pragmatic-Approval` when `approvalId` is set), as a structured result (or throw for an auth/other failure). */
    public async Invoke(method: string, path: string, body: Uint8Array | undefined, bearer: string, approvalId?: string): Promise<InvokeResult>
    {
        const C = ConsoleClient
        const headers = approvalId === undefined ? undefined : new Map<string, string>([[C.ApprovalHeader, approvalId]])
        const response = await this.transport.Send(method, this.baseUrl + path, body, bearer, headers)
        if (response.Status === C.AcceptedStatus)
        {
            const result = InvokeResult.QueuedBy(response.Status, response.Body)
            if (result.Approval === undefined)
            {
                throw new ConsoleCallError(response.Status, response.Body)
            }
            return result
        }
        if (response.Status >= C.OkLow && response.Status < C.OkHigh)
        {
            return InvokeResult.Ok(response.Status, response.Body)
        }
        if (response.Status === C.ForbiddenStatus && C.IsError(response.Body, C.AutomationForbidden))
        {
            return InvokeResult.RefusedBy(response.Status, response.Body)
        }
        if (response.Status === C.ConflictStatus && C.IsError(response.Body, C.ApprovalConflict))
        {
            return InvokeResult.ConflictBy(response.Status, response.Body)
        }
        if (response.Status === C.UnauthorizedStatus)
        {
            throw new ConsoleAuthError(response.Status)
        }
        throw new ConsoleCallError(response.Status, response.Body)
    }

    /** Send `method path` with pre-serialised `body` under `bearer` and return the raw status and parsed body, mapping
     *  only a 401 to `ConsoleAuthError`. The group-approval surface answers several non-2xx statuses structurally (202
     *  queued, 200 report, 409 conflict, 422 refused), so its caller reads the status itself rather than having a single
     *  verdict forced on it as `Invoke` does. */
    public async Call(method: string, path: string, body: Uint8Array | undefined, bearer: string): Promise<HttpResponse>
    {
        const C = ConsoleClient
        const response = await this.transport.Send(method, this.baseUrl + path, body, bearer)
        if (response.Status === C.UnauthorizedStatus)
        {
            throw new ConsoleAuthError(response.Status)
        }
        return response
    }

    /** GET `path` under `bearer`, returning the parsed 2xx body; a 401 throws `ConsoleAuthError`, any other status `ConsoleCallError`. */
    public async Get(path: string, bearer: string): Promise<unknown>
    {
        const C = ConsoleClient
        const response = await this.transport.Send(C.GetMethod, this.baseUrl + path, undefined, bearer)
        if (response.Status >= C.OkLow && response.Status < C.OkHigh)
        {
            return response.Body
        }
        if (response.Status === C.UnauthorizedStatus)
        {
            throw new ConsoleAuthError(response.Status)
        }
        throw new ConsoleCallError(response.Status, response.Body)
    }

    private static IsError(body: unknown, code: string): boolean
    {
        const C = ConsoleClient
        if (body === null || typeof body !== 'object')
        {
            return false
        }
        return (body as Record<string, unknown>)[C.ErrorField] === code
    }
}
