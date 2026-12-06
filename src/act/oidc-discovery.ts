/** One discovery fetch: the HTTP status and the parsed JSON body. */
export interface DiscoveryResponse
{
    Status: number
    Body: unknown
}

/** Fetches `<issuer>/.well-known/openid-configuration` and returns the parsed document. Injected in tests. */
export type DiscoveryFetch = (url: string) => Promise<DiscoveryResponse>

/**
 * Resolves a realm's OAuth token endpoint from its OpenID discovery document, cached per issuer so two calls fetch
 * once. The issuer must be https — loopback http (`127.0.0.1` / `localhost`) is the only exception, so the hermetic
 * test fakes work — and the document's `token_endpoint` must be a string from a 200 answer, else the lookup is refused.
 */
export class OidcDiscovery
{
    private static readonly WellKnownSuffix = '/.well-known/openid-configuration'
    private static readonly TokenEndpointField = 'token_endpoint'
    private static readonly HttpsProtocol = 'https:'
    private static readonly HttpProtocol = 'http:'
    private static readonly LoopbackHosts: readonly string[] = ['127.0.0.1', 'localhost']
    private static readonly OkStatus = 200
    private static readonly NotHttps = 'OidcDiscovery: the issuer must be https (loopback http aside): '
    private static readonly BadStatus = 'OidcDiscovery: discovery returned a non-200 status for issuer '
    private static readonly NoTokenEndpoint = 'OidcDiscovery: discovery carried no string token_endpoint for issuer '

    private readonly cache = new Map<string, string>()
    private readonly fetch: DiscoveryFetch

    public constructor(fetch?: DiscoveryFetch)
    {
        this.fetch = fetch ?? OidcDiscovery.DefaultFetch
    }

    /** The realm's token endpoint for `issuer`, from cache when seen, else fetched from the discovery document. */
    public async TokenEndpoint(issuer: string): Promise<string>
    {
        const O = OidcDiscovery
        const cached = this.cache.get(issuer)
        if (cached !== undefined)
        {
            return cached
        }
        O.AssertHttps(issuer)
        const trimmed = issuer.endsWith('/') ? issuer.slice(0, -1) : issuer
        const response = await this.fetch(trimmed + O.WellKnownSuffix)
        if (response.Status !== O.OkStatus)
        {
            throw new Error(O.BadStatus + issuer)
        }
        const body = response.Body !== null && typeof response.Body === 'object' ? response.Body as Record<string, unknown> : {}
        const endpoint = body[O.TokenEndpointField]
        if (typeof endpoint !== 'string' || endpoint.length === 0)
        {
            throw new Error(O.NoTokenEndpoint + issuer)
        }
        this.cache.set(issuer, endpoint)
        return endpoint
    }

    private static AssertHttps(issuer: string): void
    {
        const O = OidcDiscovery
        let parsed: URL
        try
        {
            parsed = new URL(issuer)
        }
        catch
        {
            throw new Error(O.NotHttps + issuer)
        }
        if (parsed.protocol === O.HttpsProtocol)
        {
            return
        }
        if (parsed.protocol === O.HttpProtocol && O.LoopbackHosts.includes(parsed.hostname))
        {
            return
        }
        throw new Error(O.NotHttps + issuer)
    }

    private static async DefaultFetch(url: string): Promise<DiscoveryResponse>
    {
        const response = await fetch(url)
        const text = await response.text()
        let body: unknown
        try
        {
            body = text.length === 0 ? undefined : JSON.parse(text)
        }
        catch
        {
            body = undefined
        }
        return { Status: response.status, Body: body }
    }
}
