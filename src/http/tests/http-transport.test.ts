import { strict as assert } from 'node:assert'
import { afterEach, test } from 'node:test'
import { FetchHttpTransport, HttpTimeoutError } from '../http-transport.js'

/** Swaps the global fetch for the duration of one test and restores it afterwards. */
const realFetch = globalThis.fetch

afterEach(() =>
{
    globalThis.fetch = realFetch
})

/** A fetch that never answers on its own; it rejects only when its AbortSignal fires (undici's behaviour). */
function stalling(): typeof fetch
{
    return ((_url: string | URL | Request, init?: RequestInit): Promise<Response> =>
        new Promise<Response>((_resolve, reject) =>
        {
            const signal = init?.signal
            if (signal === undefined || signal === null)
            {
                return
            }
            signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        })) as typeof fetch
}

/** A fetch that answers at once with the given status and JSON body. */
function answering(status: number, body: unknown): typeof fetch
{
    return ((): Promise<Response> => Promise.resolve(new Response(JSON.stringify(body), { status }))) as typeof fetch
}

test('Send maps a stalled request to a timeout error naming the method and path, not the query', async () =>
{
    globalThis.fetch = stalling()
    const transport = new FetchHttpTransport(10)
    const error = await transport.Send('POST', 'https://console.example/api/tenants?token=secret', undefined, 'bearer')
        .then(() => undefined, (e: unknown) => e)
    assert.ok(error instanceof HttpTimeoutError, 'expected an HttpTimeoutError')
    assert.equal((error as HttpTimeoutError).TimeoutMs, 10)
    assert.match((error as HttpTimeoutError).message, /POST \/api\/tenants/)
    assert.doesNotMatch((error as HttpTimeoutError).message, /secret/)
})

test('PostForm is bounded by the same timeout', async () =>
{
    globalThis.fetch = stalling()
    const transport = new FetchHttpTransport(10)
    const error = await transport.PostForm('https://idp.example/realms/x/token', new Map([['grant_type', 'client_credentials']]))
        .then(() => undefined, (e: unknown) => e)
    assert.ok(error instanceof HttpTimeoutError)
})

test('a normal answer returns the status and the parsed JSON body', async () =>
{
    globalThis.fetch = answering(201, { id: 'pragmatic-e2e' })
    const transport = new FetchHttpTransport(10)
    const response = await transport.Send('POST', 'https://console.example/api/tenants', undefined, 'bearer')
    assert.equal(response.Status, 201)
    assert.deepEqual(response.Body, { id: 'pragmatic-e2e' })
})

test('a non-timeout fetch rejection propagates unchanged', async () =>
{
    const boom = new TypeError('network down')
    globalThis.fetch = (() => Promise.reject(boom)) as typeof fetch
    const transport = new FetchHttpTransport(10000)
    const error = await transport.Send('GET', 'https://console.example/api/catalogue', undefined, 'bearer')
        .then(() => undefined, (e: unknown) => e)
    assert.equal(error, boom)
})
