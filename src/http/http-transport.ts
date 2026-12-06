import { HttpResponse } from './http-response.js'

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

/** The default transport over the Node global `fetch`. */
export class FetchHttpTransport implements IHttpTransport
{
    private static readonly FormContentType = 'application/x-www-form-urlencoded'
    private static readonly JsonContentType = 'application/json'
    private static readonly ContentTypeHeader = 'content-type'
    private static readonly AuthorizationHeader = 'authorization'
    private static readonly BearerPrefix = 'Bearer '

    public async PostForm(url: string, fields: ReadonlyMap<string, string>): Promise<HttpResponse>
    {
        const T = FetchHttpTransport
        const form = new URLSearchParams()
        for (const [name, value] of fields)
        {
            form.set(name, value)
        }
        const response = await fetch(url, {
            method: 'POST',
            headers: { [T.ContentTypeHeader]: T.FormContentType },
            body: form.toString(),
        })
        return T.Answer(response)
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
        const response = await fetch(url, {
            method,
            headers: sent,
            body: body as BodyInit | undefined,
        })
        return T.Answer(response)
    }

    private static async Answer(response: Response): Promise<HttpResponse>
    {
        const text = await response.text()
        return new HttpResponse(response.status, FetchHttpTransport.Parse(text))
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
