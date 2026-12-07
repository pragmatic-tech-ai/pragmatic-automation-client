import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { RealmTokenVerifier } from '@pragmatic-tech-ai/pragmatic-identity-source-oidc'
import { FakeOidcIdp, FakeOidcHttpClient } from '@pragmatic-tech-ai/pragmatic-identity-source-oidc/testing'
import { ConsoleClient, ConsoleAuthError, ConsoleCallError } from '../console-client.js'
import { InvokeResult, InvokeKind } from '../invoke-result.js'

const ConsoleResource = 'pragmatic-platform-admin'
const ClientId = 'coordinator'
const Bearer = 'service-token'

/** Encode a JSON value to the pre-serialised request-body bytes the client now sends. */
function Bytes(value: unknown): Uint8Array
{
    return Buffer.from(JSON.stringify(value))
}

/**
 * A console whose routes answer a 200, a 403 automation_forbidden (optionally with a reason), a 202 queued, a 202 with
 * no approval id, a 409 approval_conflict, or a 401; it records the bearer, the approval header and the raw body bytes.
 */
class FakeConsole
{
    public LastAuthorization: string | undefined
    public LastApproval: string | undefined
    public LastBody: Buffer = Buffer.alloc(0)

    private constructor(private readonly server: Server)
    {
    }

    public static async Start(): Promise<FakeConsole>
    {
        let fake: FakeConsole
        const server = createServer((req, res) =>
        {
            const chunks: Buffer[] = []
            req.on('data', chunk => chunks.push(chunk as Buffer))
            req.on('end', () =>
            {
                fake.LastAuthorization = FakeConsole.Header(req, 'authorization')
                fake.LastApproval = FakeConsole.Header(req, 'pragmatic-approval')
                fake.LastBody = Buffer.concat(chunks)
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
                if (req.url === '/forbidden-setting')
                {
                    res.statusCode = 403
                    res.end(JSON.stringify({ error: 'automation_forbidden', action: 'platform.tenants.suspend', ceiling: 'supervised', reason: 'setting' }))
                    return
                }
                if (req.url === '/queued')
                {
                    res.statusCode = 202
                    res.end(JSON.stringify({ approval: { id: 'ap_123', status: 'pending', action: 'platform.tenants.suspend', expiresAt: '2026-12-13T00:00:00.000Z' } }))
                    return
                }
                if (req.url === '/queued-link')
                {
                    res.statusCode = 202
                    res.end(JSON.stringify({ approval: { id: 'ap_124', status: 'pending', action: 'platform.tenants.suspend', expiresAt: '2026-12-13T00:00:00.000Z', link: 'https://admin.pragmatic-tech.ai/approvals/ap_124' } }))
                    return
                }
                if (req.url === '/queued-no-expiry')
                {
                    res.statusCode = 202
                    res.end(JSON.stringify({ approval: { id: 'ap_125', status: 'pending', action: 'platform.tenants.suspend', expiresAt: 'garbage' } }))
                    return
                }
                if (req.url === '/queued-bad')
                {
                    res.statusCode = 202
                    res.end(JSON.stringify({ approval: { status: 'pending', action: 'platform.tenants.suspend' } }))
                    return
                }
                if (req.url === '/conflict')
                {
                    res.statusCode = 409
                    res.end(JSON.stringify({ error: 'approval_conflict', reason: 'digest' }))
                    return
                }
                res.statusCode = 401
                res.end(JSON.stringify({ error: 'invalid_token' }))
            })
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

    private static Header(req: IncomingMessage, name: string): string | undefined
    {
        const header = req.headers[name]
        return Array.isArray(header) ? header[0] : header
    }
}

test('a 2xx route yields an un-refused result with the body surfaced', async () =>
{
    const console = await FakeConsole.Start()
    try
    {
        const result = await new ConsoleClient(console.BaseUrl()).Invoke('POST', '/ok', Bytes({ name: 'x' }), Bearer)

        assert.equal(result.Kind, InvokeKind.Ok)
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
        const result = await new ConsoleClient(console.BaseUrl()).Invoke('POST', '/forbidden', undefined, Bearer)

        assert.equal(result.Kind, InvokeKind.Refused)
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

test('a 403 automation_forbidden with a reason surfaces Kind refused and the reason', async () =>
{
    const console = await FakeConsole.Start()
    try
    {
        const result = await new ConsoleClient(console.BaseUrl()).Invoke('POST', '/forbidden-setting', undefined, Bearer)

        assert.equal(result.Kind, InvokeKind.Refused)
        assert.equal(result.Refused, true)
        assert.equal(result.Reason, 'setting')
        assert.equal(result.Ceiling, 'supervised')
    }
    finally
    {
        await console.Stop()
    }
})

test('a 202 with an approval is a queued result, not success, with the approval parsed', async () =>
{
    const console = await FakeConsole.Start()
    try
    {
        const result = await new ConsoleClient(console.BaseUrl()).Invoke('POST', '/queued', undefined, Bearer)

        assert.equal(result.Kind, InvokeKind.Queued)
        assert.equal(result.Refused, false)
        assert.equal(result.Status, 202)
        assert.notEqual(result.Approval, undefined)
        assert.equal(result.Approval?.Id, 'ap_123')
        assert.equal(result.Approval?.ActionId, 'platform.tenants.suspend')
        assert.equal(result.Approval?.Status, 'pending')
        assert.equal(result.Approval?.ExpiresAt.toISOString(), '2026-12-13T00:00:00.000Z')
        assert.equal(result.Approval?.Link, undefined, 'an older console sends no link')
    }
    finally
    {
        await console.Stop()
    }
})

test('a 202 carrying the approval link surfaces it on the queued approval', async () =>
{
    const console = await FakeConsole.Start()
    try
    {
        const result = await new ConsoleClient(console.BaseUrl()).Invoke('POST', '/queued-link', undefined, Bearer)

        assert.equal(result.Kind, InvokeKind.Queued)
        assert.equal(result.Approval?.Id, 'ap_124')
        assert.equal(result.Approval?.Link, 'https://admin.pragmatic-tech.ai/approvals/ap_124')
    }
    finally
    {
        await console.Stop()
    }
})

test('a 202 whose body carries no approval id is a ConsoleCallError, never a queued success', async () =>
{
    const console = await FakeConsole.Start()
    try
    {
        const client = new ConsoleClient(console.BaseUrl())
        await assert.rejects(() => client.Invoke('POST', '/queued-bad', undefined, Bearer), ConsoleCallError)
    }
    finally
    {
        await console.Stop()
    }
})

test('a 202 whose approval carries no parseable expiresAt is a ConsoleCallError, never a queued outcome that cannot be printed', async () =>
{
    const console = await FakeConsole.Start()
    try
    {
        const client = new ConsoleClient(console.BaseUrl())
        await assert.rejects(() => client.Invoke('POST', '/queued-no-expiry', undefined, Bearer), ConsoleCallError)
    }
    finally
    {
        await console.Stop()
    }
})

test('a 409 approval_conflict is a conflict result carrying the reason', async () =>
{
    const console = await FakeConsole.Start()
    try
    {
        const result = await new ConsoleClient(console.BaseUrl()).Invoke('POST', '/conflict', undefined, Bearer, 'ap_123')

        assert.equal(result.Kind, InvokeKind.Conflict)
        assert.equal(result.Refused, false)
        assert.equal(result.Status, 409)
        assert.equal(result.Reason, 'digest')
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
        await assert.rejects(() => client.Invoke('POST', '/anything', undefined, Bearer), ConsoleAuthError)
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
        await new ConsoleClient(console.BaseUrl()).Invoke('POST', '/ok', undefined, Bearer)

        assert.equal(console.LastAuthorization, 'Bearer ' + Bearer)
    }
    finally
    {
        await console.Stop()
    }
})

test('an approval id is sent on the Pragmatic-Approval header', async () =>
{
    const console = await FakeConsole.Start()
    try
    {
        await new ConsoleClient(console.BaseUrl()).Invoke('POST', '/ok', undefined, Bearer, 'ap_789')

        assert.equal(console.LastApproval, 'ap_789')
    }
    finally
    {
        await console.Stop()
    }
})

test('no approval id means no Pragmatic-Approval header', async () =>
{
    const console = await FakeConsole.Start()
    try
    {
        await new ConsoleClient(console.BaseUrl()).Invoke('POST', '/ok', undefined, Bearer)

        assert.equal(console.LastApproval, undefined)
    }
    finally
    {
        await console.Stop()
    }
})

test('the body bytes are sent verbatim to the console', async () =>
{
    const console = await FakeConsole.Start()
    try
    {
        const body = Buffer.from('{"code":"xyz","n":1}')
        await new ConsoleClient(console.BaseUrl()).Invoke('POST', '/ok', body, Bearer)

        assert.equal(Buffer.compare(console.LastBody, body), 0)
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

test('InvokeResult.RefusedBy reads action, ceiling and reason from the automation_forbidden body', () =>
{
    const result = InvokeResult.RefusedBy(403, { error: 'automation_forbidden', action: 'a:b', ceiling: 'none', reason: 'ceiling' })

    assert.equal(result.Kind, InvokeKind.Refused)
    assert.equal(result.Refused, true)
    assert.equal(result.ActionId, 'a:b')
    assert.equal(result.Ceiling, 'none')
    assert.equal(result.Reason, 'ceiling')
})
