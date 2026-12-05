import { createLocalJWKSet, decodeProtectedHeader, jwtVerify, type JWK } from 'jose'

/**
 * Test support: B1's `ClientAssertionVerifier`, mirrored with jose, because `pragmatic-tenant-idp` is a container
 * service and not a published package. It applies every check from that verifier
 * (`pragmatic-tenant-idp/src/clients/client-assertion-verifier.ts`): header `alg` ES256/RS256 with the registered
 * `kid`, `iss === sub === clientId`, `aud` exactly the realm issuer, `exp - iat <= 60`, `iat` not in the future, the
 * required-claims set, and a one-shot `jti`. Used by the token-client contract test and the whole-chain e2e so the
 * fake token endpoint accepts exactly what the real realm would.
 */
export class B1AssertionMirror
{
    private static readonly MaxLifetimeSeconds = 60
    private static readonly SkewSeconds = 5
    private static readonly MsPerSecond = 1000
    private static readonly Es256 = 'ES256'
    private static readonly Rs256 = 'RS256'
    private static readonly RequiredClaims: readonly string[] = ['iss', 'sub', 'exp', 'iat', 'jti']

    private readonly jwks: ReturnType<typeof createLocalJWKSet>
    private readonly seenJtis = new Set<string>()

    public constructor(
        private readonly key: JWK,
        private readonly clientId: string,
        private readonly audience: string,
        private readonly now: () => Date)
    {
        this.jwks = createLocalJWKSet({ keys: [key] })
    }

    /** Whether `assertion` passes every B1 check (a false stands for B1's opaque `invalid_client`). */
    public async Accepts(assertion: string): Promise<boolean>
    {
        try
        {
            return await this.Check(assertion)
        }
        catch
        {
            return false
        }
    }

    private async Check(assertion: string): Promise<boolean>
    {
        const M = B1AssertionMirror
        const header = decodeProtectedHeader(assertion)
        if ((header.alg !== M.Es256 && header.alg !== M.Rs256) || typeof header.kid !== 'string' || header.kid !== this.key.kid)
        {
            return false
        }
        const now = this.now()
        const { payload } = await jwtVerify(assertion, this.jwks, {
            algorithms: [M.Es256, M.Rs256],
            audience: this.audience,
            currentDate: now,
            clockTolerance: M.SkewSeconds,
            requiredClaims: [...M.RequiredClaims],
        })
        if (payload.iss !== this.clientId || payload.sub !== this.clientId)
        {
            return false
        }
        if (typeof payload.iat !== 'number' || typeof payload.exp !== 'number' || typeof payload.jti !== 'string' || payload.jti.length === 0)
        {
            return false
        }
        const nowSeconds = Math.floor(now.getTime() / M.MsPerSecond)
        if (payload.iat > nowSeconds + M.SkewSeconds || payload.exp - payload.iat > M.MaxLifetimeSeconds)
        {
            return false
        }
        if (this.seenJtis.has(payload.jti))
        {
            return false
        }
        this.seenJtis.add(payload.jti)
        return true
    }
}
