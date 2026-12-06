import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { decodeJwt } from 'jose'
import { LocalEcSigner } from '../../crypto/local-ec-signer.js'
import { RealmTokenClient } from '../realm-token-client.js'
import { B1AssertionMirror } from '../../tests/b1-assertion-mirror.js'

const ClientId = 'coordinator'
const Issuer = 'https://login.pragmatic-tech.ai/realms/pragmatic-001'
const Resource = 'pragmatic-platform-admin'

/** A token endpoint that answers a canned service token and records every posted form. */
class FakeTokenEndpoint
{
    public readonly Posts: Array<Record<string, string>> = []
    public ExpiresIn: unknown = 300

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

        const verifier = new B1AssertionMirror(signer.PublicJwk, ClientId, Issuer, () => new Date())
        assert.equal(await verifier.Accepts(assertion), true)

        const tampered = assertion.slice(0, -4) + 'AAAA'
        assert.equal(await new B1AssertionMirror(signer.PublicJwk, ClientId, Issuer, () => new Date()).Accepts(tampered), false)

        const expiredClient = new RealmTokenClient(signer, ClientId, Issuer, endpoint.Url(), () => new Date('2020-01-01T00:00:00Z'))
        await expiredClient.Acquire(Resource)
        const expired = endpoint.Posts[endpoint.Posts.length - 1].client_assertion
        assert.equal(await new B1AssertionMirror(signer.PublicJwk, ClientId, Issuer, () => new Date()).Accepts(expired), false)
    }
    finally
    {
        await endpoint.Stop()
    }
})

for (const [label, expiresIn] of [['missing', undefined], ['zero', 0], ['negative', -5], ['a string', '300'], ['null', null]] as const)
{
    test(`a token response whose expires_in is ${label} is refused, never cached`, async () =>
    {
        const endpoint = await FakeTokenEndpoint.Start()
        try
        {
            endpoint.ExpiresIn = expiresIn
            const signer = await LocalEcSigner.Create()
            const client = new RealmTokenClient(signer, ClientId, Issuer, endpoint.Url(), () => new Date())

            await assert.rejects(client.Acquire(Resource), /token response carried no valid expires_in/)
            await assert.rejects(client.Acquire(Resource), /token response carried no valid expires_in/)
            assert.equal(endpoint.Posts.length, 2)
        }
        finally
        {
            await endpoint.Stop()
        }
    })
}
