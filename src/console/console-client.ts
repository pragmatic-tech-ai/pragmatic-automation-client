import { InvokeResult } from './invoke-result.js'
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

/** The console answered with an unexpected status (not 2xx, not 401, not a 403 automation_forbidden). */
export class ConsoleCallError extends Error
{
    public constructor(public readonly Status: number, public readonly Body: unknown)
    {
        super(ConsoleClient.CallErrorMessage + Status)
        this.name = ConsoleCallError.name
    }
}

/**
 * Calls one console route with a realm service bearer and turns the answer into an `InvokeResult`. A 2xx is an
 * un-refused result; a 403 whose body is `automation_forbidden` is a refused result carrying the action + ceiling the
 * server reported (the client relays the server's verdict — it never decides allow/deny); a 401 is a `ConsoleAuthError`
 * and any other status a `ConsoleCallError`. Enforcement is the server's; this client cannot widen authority.
 */
export class ConsoleClient
{
    public static readonly AuthErrorMessage = 'ConsoleClient: the bearer was rejected with status '
    public static readonly CallErrorMessage = 'ConsoleClient: unexpected console status '
    private static readonly AutomationForbidden = 'automation_forbidden'
    private static readonly ErrorField = 'error'
    private static readonly ForbiddenStatus = 403
    private static readonly UnauthorizedStatus = 401
    private static readonly OkLow = 200
    private static readonly OkHigh = 300

    private readonly transport: IHttpTransport

    public constructor(private readonly baseUrl: string, transport?: IHttpTransport)
    {
        this.transport = transport ?? new FetchHttpTransport()
    }

    /** Send `method path` with `body` under `bearer`, as a structured result (or throw for an auth/other failure). */
    public async Invoke(method: string, path: string, body: unknown, bearer: string): Promise<InvokeResult>
    {
        const C = ConsoleClient
        const response = await this.transport.Send(method, this.baseUrl + path, body, bearer)
        if (response.Status >= C.OkLow && response.Status < C.OkHigh)
        {
            return InvokeResult.Ok(response.Status, response.Body)
        }
        if (response.Status === C.ForbiddenStatus && C.IsAutomationForbidden(response.Body))
        {
            return InvokeResult.RefusedBy(response.Status, response.Body)
        }
        if (response.Status === C.UnauthorizedStatus)
        {
            throw new ConsoleAuthError(response.Status)
        }
        throw new ConsoleCallError(response.Status, response.Body)
    }

    private static IsAutomationForbidden(body: unknown): boolean
    {
        const C = ConsoleClient
        if (body === null || typeof body !== 'object')
        {
            return false
        }
        return (body as Record<string, unknown>)[C.ErrorField] === C.AutomationForbidden
    }
}
