import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OidcDiscovery, type DiscoveryResponse } from '../oidc-discovery.js'

const Issuer = 'https://login.pragmatic-tech.ai/realms/pragmatic-001'
const TokenEndpoint = Issuer + '/protocol/openid-connect/token'

/** A fetcher that records the urls it was asked for and answers a canned discovery document. */
class RecordingFetcher
{
    public readonly Urls: string[] = []

    public constructor(private readonly answer: DiscoveryResponse)
    {
    }

    public Fetch = async (url: string): Promise<DiscoveryResponse> =>
    {
        this.Urls.push(url)
        return this.answer
    }
}

test('TokenEndpoint reads token_endpoint from the issuer discovery document', async () =>
{
    const fetcher = new RecordingFetcher({ Status: 200, Body: { token_endpoint: TokenEndpoint } })
    const discovery = new OidcDiscovery(fetcher.Fetch)

    const endpoint = await discovery.TokenEndpoint(Issuer)

    assert.equal(endpoint, TokenEndpoint)
    assert.equal(fetcher.Urls[0], Issuer + '/.well-known/openid-configuration')
})

test('TokenEndpoint caches per issuer: two calls fetch once', async () =>
{
    const fetcher = new RecordingFetcher({ Status: 200, Body: { token_endpoint: TokenEndpoint } })
    const discovery = new OidcDiscovery(fetcher.Fetch)

    await discovery.TokenEndpoint(Issuer)
    const second = await discovery.TokenEndpoint(Issuer)

    assert.equal(second, TokenEndpoint)
    assert.equal(fetcher.Urls.length, 1)
})

test('a loopback http issuer is allowed for discovery', async () =>
{
    const loopback = 'http://127.0.0.1:9000/realms/x'
    const fetcher = new RecordingFetcher({ Status: 200, Body: { token_endpoint: loopback + '/token' } })
    const discovery = new OidcDiscovery(fetcher.Fetch)

    const endpoint = await discovery.TokenEndpoint(loopback)

    assert.equal(endpoint, loopback + '/token')
})

test('a non-https, non-loopback issuer is refused before any fetch', async () =>
{
    const fetcher = new RecordingFetcher({ Status: 200, Body: { token_endpoint: TokenEndpoint } })
    const discovery = new OidcDiscovery(fetcher.Fetch)

    await assert.rejects(() => discovery.TokenEndpoint('http://login.example.com/realms/x'))
    assert.equal(fetcher.Urls.length, 0)
})

test('a non-200 discovery answer is refused', async () =>
{
    const fetcher = new RecordingFetcher({ Status: 404, Body: {} })
    const discovery = new OidcDiscovery(fetcher.Fetch)

    await assert.rejects(() => discovery.TokenEndpoint(Issuer))
})

test('a discovery document without a string token_endpoint is refused', async () =>
{
    const fetcher = new RecordingFetcher({ Status: 200, Body: { token_endpoint: 42 } })
    const discovery = new OidcDiscovery(fetcher.Fetch)

    await assert.rejects(() => discovery.TokenEndpoint(Issuer))
})
