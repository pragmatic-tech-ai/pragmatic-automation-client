import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { RealmTokenVerifier } from '@pragmatic-tech-ai/pragmatic-identity-source-oidc'
import { FakeOidcIdp, FakeOidcHttpClient } from '@pragmatic-tech-ai/pragmatic-identity-source-oidc/testing'
import { ConsoleClient, ConsoleAuthError } from '../console-client.js'
import { InvokeResult } from '../invoke-result.js'

const ConsoleResource = 'pragmatic-platform-admin'
const ClientId = 'coordinator'
const Bearer = 'service-token'

/** A console whose routes answer a 200, a 403 automation_forbidden, or a 401, and which records the bearer it saw. */
class FakeConsole
{
    public LastAuthorization: string | undefined

    private constructor(private readonly server: Server)
    {
    }

    public static async Start(): Promise<FakeConsole>
    {
        let fake: FakeConsole
        const server = createServer((req, res) =>
        {
            fake.LastAuthorization = FakeConsole.Header(req)
            res.setHeader('content-type', 'application/json')
            if (req.url === '/ok')
            {
                res.statusCode = 200
                res.end(JSON.stringify({ applied: true }))
                return
            }
            if (req.url === '/forbidden')
            {
                res.statusCode = 403
                res.end(JSON.stringify({ error: 'automation_forbidden', action: 'platform-admin:tenant.delete', ceiling: 'none' }))
                return
            }
            res.statusCode = 401
            res.end(JSON.stringify({ error: 'invalid_token' }))
        })
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
        fake = new FakeConsole(server)
        return fake
    }

    public BaseUrl(): string
    {
        return 'http://127.0.0.1:' + (this.server.address() as AddressInfo).port
    }

    public async Stop(): Promise<void>
    {
        await new Promise<void>(resolve => this.server.close(() => resolve()))
    }

    private static Header(req: IncomingMessage): string | undefined
    {
        const header = req.headers.authorization
        return Array.isArray(header) ? header[0] : header
    }
}

test('a 2xx route yields an un-refused result with the body surfaced', async () =>
{
    const console = await FakeConsole.Start()
    try
    {
        const result = await new ConsoleClient(console.BaseUrl()).Invoke('POST', '/ok', { name: 'x' }, Bearer)

        assert.equal(result.Status, 200)
        assert.equal(result.Refused, false)
        assert.deepEqual(result.Body, { applied: true })
    }
    finally
    {
        await console.Stop()
    }
})

test('a 403 automation_forbidden is a refused result carrying the action and ceiling, not a throw', async () =>
{
    const console = await FakeConsole.Start()
    try
    {
        const result = await new ConsoleClient(console.BaseUrl()).Invoke('POST', '/forbidden', {}, Bearer)

        assert.equal(result.Refused, true)
        assert.equal(result.Status, 403)
        assert.equal(result.ActionId, 'platform-admin:tenant.delete')
        assert.equal(result.Ceiling, 'none')
    }
    finally
    {
        await console.Stop()
    }
})

test('a 401 is thrown as a ConsoleAuthError, never a refusal', async () =>
{
    const console = await FakeConsole.Start()
    try
    {
        const client = new ConsoleClient(console.BaseUrl())
        await assert.rejects(() => client.Invoke('POST', '/anything', {}, Bearer), ConsoleAuthError)
    }
    finally
    {
        await console.Stop()
    }
})

test('the bearer is sent on the authorization header', async () =>
{
    const console = await FakeConsole.Start()
    try
    {
        await new ConsoleClient(console.BaseUrl()).Invoke('POST', '/ok', {}, Bearer)

        assert.equal(console.LastAuthorization, 'Bearer ' + Bearer)
    }
    finally
    {
        await console.Stop()
    }
})

test('a service token in B1 issued shape verifies under B2 RealmTokenVerifier (console audience, at+jwt, no sid)', async () =>
{
    const idp = await FakeOidcIdp.Create('https://login.pragmatic-tech.ai/realms/pragmatic-001')
    const http = new FakeOidcHttpClient(idp)
    const verifier = new RealmTokenVerifier({
        Issuer: idp.Issuer,
        DiscoveryUrl: idp.DiscoveryUrl,
        Audience: [ConsoleResource],
        Type: 'at+jwt',
        ClockSkewSeconds: 60,
        Http: http,
    })
    const subject = 'service:' + ClientId
    const token = await idp.MintIdToken({
        sub: subject,
        aud: ConsoleResource,
        azp: ClientId,
        client_id: ClientId,
        pragmatic_principal: 'service',
        roles: ['staff'],
        app_roles: { [ConsoleResource]: ['operator.full'] },
    }, { typ: 'at+jwt', expSecondsFromNow: 300 })

    const principal = await verifier.Verify(token)

    assert.notEqual(principal, undefined)
    assert.equal(principal?.Subject, subject)
    assert.equal(principal?.AuthorizedParty, ClientId)
    assert.equal(principal?.Claims.pragmatic_principal, 'service')
    assert.deepEqual(principal?.Roles.RolesOf(ConsoleResource), ['operator.full'])
})

test('InvokeResult.RefusedBy reads action and ceiling from the automation_forbidden body', () =>
{
    const result = InvokeResult.RefusedBy(403, { error: 'automation_forbidden', action: 'a:b', ceiling: 'none' })

    assert.equal(result.Refused, true)
    assert.equal(result.ActionId, 'a:b')
    assert.equal(result.Ceiling, 'none')
})
