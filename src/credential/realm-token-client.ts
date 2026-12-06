import { ClientAssertion } from './client-assertion.js'
import type { IEcSigner } from '../crypto/ec-signer.js'
import { FetchHttpTransport, type IHttpTransport } from '../http/http-transport.js'

/** A cached service token: the bearer and the wall-clock millis past which it must be refreshed (exp minus the skew). */
class CachedToken
{
    public constructor(public readonly Token: string, public readonly RefreshAtMillis: number)
    {
    }
}

/**
 * Exchanges a KMS-signed `private_key_jwt` for a realm service `at+jwt` at the token endpoint (`client_credentials`
 * grant, RFC 7523 / RFC 8693 `resource`). A fresh assertion — `aud` = the realm issuer, a unique `jti` — is minted on
 * every exchange, so the realm's one-shot jti store never sees a replay. Tokens are cached per resource and refreshed
 * before `exp` minus a 30s skew, so an expired bearer is never sent. A non-2xx token response is an error (not a
 * refusal — a refusal is only the console's 403), and so is a 2xx one without a positive numeric `expires_in`: the
 * realm always sends it (B1), so its absence is a contract violation, not a token to cache for zero seconds.
 */
export class RealmTokenClient
{
    private static readonly GrantType = 'client_credentials'
    private static readonly AssertionType = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'
    private static readonly RefreshSkewSeconds = 30
    private static readonly GrantTypeField = 'grant_type'
    private static readonly AssertionTypeField = 'client_assertion_type'
    private static readonly AssertionField = 'client_assertion'
    private static readonly ResourceField = 'resource'
    private static readonly AccessTokenField = 'access_token'
    private static readonly ExpiresInField = 'expires_in'
    private static readonly MsPerSecond = 1000
    private static readonly OkStatus = 200
    private static readonly ExchangeFailed = 'RealmTokenClient: token exchange failed with status '
    private static readonly NoAccessToken = 'RealmTokenClient: token response carried no access_token'
    private static readonly NoExpiresIn = 'RealmTokenClient: token response carried no valid expires_in'

    private readonly cache = new Map<string, CachedToken>()
    private readonly transport: IHttpTransport

    public constructor(
        private readonly signer: IEcSigner,
        private readonly clientId: string,
        private readonly issuer: string,
        private readonly tokenEndpoint: string,
        private readonly now: () => Date = () => new Date(),
        transport?: IHttpTransport)
    {
        this.transport = transport ?? new FetchHttpTransport()
    }

    /** A valid service `at+jwt` for `resource` — the cached one while fresh, otherwise a freshly exchanged one. */
    public async Acquire(resource: string): Promise<string>
    {
        const nowMillis = this.now().getTime()
        const cached = this.cache.get(resource)
        if (cached !== undefined && nowMillis < cached.RefreshAtMillis)
        {
            return cached.Token
        }
        return this.Exchange(resource, nowMillis)
    }

    private async Exchange(resource: string, nowMillis: number): Promise<string>
    {
        const R = RealmTokenClient
        const assertion = await ClientAssertion.Mint(this.signer, this.clientId, this.issuer, this.now)
        const fields = new Map<string, string>([
            [R.GrantTypeField, R.GrantType],
            [R.AssertionTypeField, R.AssertionType],
            [R.AssertionField, assertion],
            [R.ResourceField, resource],
        ])
        const response = await this.transport.PostForm(this.tokenEndpoint, fields)
        if (response.Status !== R.OkStatus)
        {
            throw new Error(R.ExchangeFailed + response.Status)
        }
        const body = response.Body as Record<string, unknown>
        const token = body[R.AccessTokenField]
        if (typeof token !== 'string' || token.length === 0)
        {
            throw new Error(R.NoAccessToken)
        }
        const expiresIn = body[R.ExpiresInField]
        if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0)
        {
            throw new Error(R.NoExpiresIn)
        }
        const refreshAt = nowMillis + Math.max(expiresIn - R.RefreshSkewSeconds, 0) * R.MsPerSecond
        this.cache.set(resource, new CachedToken(token, refreshAt))
        return token
    }
}
