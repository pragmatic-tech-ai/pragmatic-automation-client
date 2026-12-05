import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createLocalJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify, type JWK } from 'jose'
import { LocalEcSigner } from '../../crypto/local-ec-signer.js'
import { RealmTokenClient } from '../realm-token-client.js'

const ClientId = 'coordinator'
const Issuer = 'https://login.pragmatic-tech.ai/realms/pragmatic-001'
const Resource = 'pragmatic-platform-admin'

/** A token endpoint that answers a canned service token and records every posted form. */
class FakeTokenEndpoint
{
    public readonly Posts: Array<Record<string, string>> = []
    public ExpiresIn = 300

    private constructor(private readonly server: Server)
    {
    }

    public static async Start(): Promise<FakeTokenEndpoint>
    {
        let fake: FakeTokenEndpoint
        const server = createServer((req, res) =>
        {
            const chunks: Buffer[] = []
            req.on('data', chunk => chunks.push(chunk as Buffer))
            req.on('end', () =>
            {
                const form = new URLSearchParams(Buffer.concat(chunks).toString())
                fake.Posts.push(Object.fromEntries(form.entries()))
                res.setHeader('content-type', 'application/json')
                res.end(JSON.stringify({ access_token: 'service-token', token_type: 'Bearer', expires_in: fake.ExpiresIn }))
            })
        })
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
        fake = new FakeTokenEndpoint(server)
        return fake
    }

    public Url(): string
    {
        return 'http://127.0.0.1:' + (this.server.address() as AddressInfo).port + '/token'
    }

    public async Stop(): Promise<void>
    {
        await new Promise<void>(resolve => this.server.close(() => resolve()))
    }
}

/** A clock the test advances by hand. */
class Clock
{
    public constructor(public Millis: number)
    {
    }

    public Now(): Date
    {
        return new Date(this.Millis)
    }
}

/**
 * B1's ClientAssertionVerifier, mirrored with jose (pragmatic-tenant-idp is a container service, not a published
 * package). Every check from src/clients/client-assertion-verifier.ts: ES256/RS256 + registered kid, iss === sub ===
 * clientId, aud === the realm issuer, exp - iat <= 60, iat not in the future, a required-claims set, and a one-shot jti.
 */
class B1AssertionVerifier
{
    private static readonly MaxLifetimeSeconds = 60
    private static readonly SkewSeconds = 5
    private static readonly MsPerSecond = 1000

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
        const V = B1AssertionVerifier
        const header = decodeProtectedHeader(assertion)
        if ((header.alg !== 'ES256' && header.alg !== 'RS256') || typeof header.kid !== 'string' || header.kid !== this.key.kid)
        {
            return false
        }
        const now = this.now()
        const { payload } = await jwtVerify(assertion, this.jwks, {
            algorithms: ['ES256', 'RS256'],
            audience: this.audience,
            currentDate: now,
            clockTolerance: V.SkewSeconds,
            requiredClaims: ['iss', 'sub', 'exp', 'iat', 'jti'],
        })
        if (payload.iss !== this.clientId || payload.sub !== this.clientId)
        {
            return false
        }
        if (typeof payload.iat !== 'number' || typeof payload.exp !== 'number' || typeof payload.jti !== 'string' || payload.jti.length === 0)
        {
            return false
        }
        const nowSeconds = Math.floor(now.getTime() / V.MsPerSecond)
        if (payload.iat > nowSeconds + V.SkewSeconds || payload.exp - payload.iat > V.MaxLifetimeSeconds)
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

test('Acquire posts the client_credentials form and returns the service token', async () =>
{
    const endpoint = await FakeTokenEndpoint.Start()
    try
    {
        const signer = await LocalEcSigner.Create()
        const client = new RealmTokenClient(signer, ClientId, Issuer, endpoint.Url(), () => new Date())

        const token = await client.Acquire(Resource)

        assert.equal(token, 'service-token')
        assert.equal(endpoint.Posts.length, 1)
        const form = endpoint.Posts[0]
        assert.equal(form.grant_type, 'client_credentials')
        assert.equal(form.client_assertion_type, 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer')
        assert.equal(form.resource, Resource)
        assert.ok(form.client_assertion.length > 0)
    }
    finally
    {
        await endpoint.Stop()
    }
})

test('a second Acquire within the token window returns the cache without re-exchanging', async () =>
{
    const endpoint = await FakeTokenEndpoint.Start()
    try
    {
        const signer = await LocalEcSigner.Create()
        const clock = new Clock(Date.parse('2026-12-05T12:00:00Z'))
        const client = new RealmTokenClient(signer, ClientId, Issuer, endpoint.Url(), () => clock.Now())

        await client.Acquire(Resource)
        clock.Millis += 200_000 // still inside the 300s window minus the 30s skew
        await client.Acquire(Resource)

        assert.equal(endpoint.Posts.length, 1)
    }
    finally
    {
        await endpoint.Stop()
    }
})

test('Acquire re-exchanges past the refresh window with a fresh jti', async () =>
{
    const endpoint = await FakeTokenEndpoint.Start()
    try
    {
        const signer = await LocalEcSigner.Create()
        const clock = new Clock(Date.parse('2026-12-05T12:00:00Z'))
        const client = new RealmTokenClient(signer, ClientId, Issuer, endpoint.Url(), () => clock.Now())

        await client.Acquire(Resource)
        clock.Millis += 280_000 // past exp(300s) - skew(30s)
        await client.Acquire(Resource)

        assert.equal(endpoint.Posts.length, 2)
        const firstJti = decodeJwt(endpoint.Posts[0].client_assertion).jti
        const secondJti = decodeJwt(endpoint.Posts[1].client_assertion).jti
        assert.notEqual(firstJti, secondJti)
    }
    finally
    {
        await endpoint.Stop()
    }
})

test('the assertion RealmTokenClient mints passes B1 ClientAssertionVerifier; tampered and expired fail', async () =>
{
    const endpoint = await FakeTokenEndpoint.Start()
    try
    {
        const signer = await LocalEcSigner.Create()
        const client = new RealmTokenClient(signer, ClientId, Issuer, endpoint.Url(), () => new Date())
        await client.Acquire(Resource)
        const assertion = endpoint.Posts[0].client_assertion

        const verifier = new B1AssertionVerifier(signer.PublicJwk, ClientId, Issuer, () => new Date())
        assert.equal(await verifier.Accepts(assertion), true)

        const tampered = assertion.slice(0, -4) + 'AAAA'
        assert.equal(await new B1AssertionVerifier(signer.PublicJwk, ClientId, Issuer, () => new Date()).Accepts(tampered), false)

        const expiredClient = new RealmTokenClient(signer, ClientId, Issuer, endpoint.Url(), () => new Date('2020-01-01T00:00:00Z'))
        await expiredClient.Acquire(Resource)
        const expired = endpoint.Posts[endpoint.Posts.length - 1].client_assertion
        assert.equal(await new B1AssertionVerifier(signer.PublicJwk, ClientId, Issuer, () => new Date()).Accepts(expired), false)
    }
    finally
    {
        await endpoint.Stop()
    }
})
