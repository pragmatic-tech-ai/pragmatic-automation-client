import { HttpResponse } from './http-response.js'

/**
 * The transport seam the token and console clients send over: a form POST (the realm token exchange) and a
 * bearer-authenticated JSON call (a console route). Injected in tests; `FetchHttpTransport` is the default. Both return
 * the status and parsed body rather than throwing on a non-2xx — each client decides what a given status means.
 */
export interface IHttpTransport
{
    PostForm(url: string, fields: ReadonlyMap<string, string>): Promise<HttpResponse>
    Send(method: string, url: string, body: unknown, bearer: string): Promise<HttpResponse>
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

    public async Send(method: string, url: string, body: unknown, bearer: string): Promise<HttpResponse>
    {
        const T = FetchHttpTransport
        const headers: Record<string, string> = { [T.AuthorizationHeader]: T.BearerPrefix + bearer }
        if (body !== undefined)
        {
            headers[T.ContentTypeHeader] = T.JsonContentType
        }
        const response = await fetch(url, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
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
