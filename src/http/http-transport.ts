import { HttpResponse } from './http-response.js'

/**
 * A console call was aborted because it produced no response within the transport's request timeout. Thrown in place of
 * the bare `TypeError: fetch failed` the Node runtime raises when a request rides its ~300s default with no reply, so an
 * operator sees an intentional, legible failure. The message carries the method and the path only (never the query,
 * which can hold a bearer or an approval id) and warns that a mutation may or may not have run.
 */
export class HttpTimeoutError extends Error
{
    private static readonly ErrorName = 'HttpTimeoutError'
    private static readonly Prefix = 'The console did not answer '
    private static readonly WithinInfix = ' within '
    private static readonly MsSuffix = ' ms; the request was aborted. If it was a mutation it may or may not have run — check the console before retrying.'

    public constructor(public readonly TimeoutMs: number, method: string, url: string)
    {
        super(HttpTimeoutError.Prefix + method + ' ' + HttpTimeoutError.Target(url) + HttpTimeoutError.WithinInfix + String(TimeoutMs) + HttpTimeoutError.MsSuffix)
        this.name = HttpTimeoutError.ErrorName
    }

    /** The request path without its query, so a bearer or approval id carried in the query never reaches the message. */
    private static Target(url: string): string
    {
        try
        {
            return new URL(url).pathname
        }
        catch
        {
            return url
        }
    }
}

/**
 * The transport seam the token and console clients send over: a form POST (the realm token exchange) and a
 * bearer-authenticated call (a console route). Injected in tests; `FetchHttpTransport` is the default. Both return
 * the status and parsed body rather than throwing on a non-2xx — each client decides what a given status means.
 * `Send` takes the body as pre-serialised bytes (so a queued request and its redeem send byte-identical content) and
 * an optional extra-header map (the console uses it for `Pragmatic-Approval`).
 */
export interface IHttpTransport
{
    PostForm(url: string, fields: ReadonlyMap<string, string>): Promise<HttpResponse>
    Send(method: string, url: string, body: Uint8Array | undefined, bearer: string, headers?: ReadonlyMap<string, string>): Promise<HttpResponse>
}

/**
 * The default transport over the Node global `fetch`. Every call is bounded by an explicit request timeout: an
 * `AbortSignal` aborts a request (headers or body) that stalls past `timeoutMs`, and the stall is reported as an
 * `HttpTimeoutError` rather than Node's default ~300s `fetch failed`. The timeout covers the whole exchange, response
 * body included, so a connection that goes quiet mid-body fails fast too.
 */
export class FetchHttpTransport implements IHttpTransport
{
    /** The request timeout when none is given: well under the runtime's ~300s default, long enough for a legitimate call. */
    public static readonly DefaultTimeoutMs = 120000
    private static readonly FormContentType = 'application/x-www-form-urlencoded'
    private static readonly JsonContentType = 'application/json'
    private static readonly ContentTypeHeader = 'content-type'
    private static readonly AuthorizationHeader = 'authorization'
    private static readonly BearerPrefix = 'Bearer '
    private static readonly PostMethod = 'POST'

    public constructor(private readonly timeoutMs: number = FetchHttpTransport.DefaultTimeoutMs)
    {
    }

    public async PostForm(url: string, fields: ReadonlyMap<string, string>): Promise<HttpResponse>
    {
        const T = FetchHttpTransport
        const form = new URLSearchParams()
        for (const [name, value] of fields)
        {
            form.set(name, value)
        }
        return this.Exchange(T.PostMethod, url, {
            method: T.PostMethod,
            headers: { [T.ContentTypeHeader]: T.FormContentType },
            body: form.toString(),
        })
    }

    public async Send(method: string, url: string, body: Uint8Array | undefined, bearer: string, headers?: ReadonlyMap<string, string>): Promise<HttpResponse>
    {
        const T = FetchHttpTransport
        const sent: Record<string, string> = { [T.AuthorizationHeader]: T.BearerPrefix + bearer }
        if (body !== undefined)
        {
            sent[T.ContentTypeHeader] = T.JsonContentType
        }
        if (headers !== undefined)
        {
            for (const [name, value] of headers)
            {
                sent[name] = value
            }
        }
        return this.Exchange(method, url, {
            method,
            headers: sent,
            body: body as BodyInit | undefined,
        })
    }

    /** One bounded round trip: fetch and read the body under a single abort timer, mapping a timed-out abort to `HttpTimeoutError`. */
    private async Exchange(method: string, url: string, init: RequestInit): Promise<HttpResponse>
    {
        const controller = new AbortController()
        let timedOut = false
        const timer = setTimeout(() =>
        {
            timedOut = true
            controller.abort()
        }, this.timeoutMs)
        try
        {
            const response = await fetch(url, { ...init, signal: controller.signal })
            const text = await response.text()
            return new HttpResponse(response.status, FetchHttpTransport.Parse(text))
        }
        catch (err)
        {
            if (timedOut)
            {
                throw new HttpTimeoutError(this.timeoutMs, method, url)
            }
            throw err
        }
        finally
        {
            clearTimeout(timer)
        }
    }

    private static Parse(text: string): unknown
    {
        if (text.length === 0)
        {
            return undefined
        }
        try
        {
            return JSON.parse(text)
        }
        catch
        {
            return text
        }
    }
}
