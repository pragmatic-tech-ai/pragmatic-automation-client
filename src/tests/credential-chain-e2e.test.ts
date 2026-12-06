import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { RealmTokenVerifier } from '@pragmatic-tech-ai/pragmatic-identity-source-oidc'
import { FakeOidcIdp, FakeOidcHttpClient } from '@pragmatic-tech-ai/pragmatic-identity-source-oidc/testing'
import { LocalEcSigner } from '../crypto/local-ec-signer.js'
import { ConsoleClient } from '../console/console-client.js'
import { AutomationClient } from '../automation-client.js'
import { B1AssertionMirror } from './b1-assertion-mirror.js'

const ClientId = 'coordinator'
const Resource = 'pragmatic-platform-admin'
const AutonomousPath = '/tenants/apply'
const NonePath = '/tenants/delete'
const ActionsPath = '/api/automation/actions'
const NoneActionId = 'platform-admin:tenant.delete'

/** The whole hermetic stack: a realm (assertion check + service-token mint) and a console (bearer verify + ceiling). */
class CredentialChainStack
{
    private constructor(
        public readonly Signer: LocalEcSigner,
        public readonly Issuer: string,
        public readonly TokenEndpoint: string,
        public readonly ConsoleBaseUrl: string,
        private readonly realmServer: Server,
        private readonly consoleServer: Server)
    {
    }

    public static async Start(): Promise<CredentialChainStack>
    {
        const issuer = 'https://login.pragmatic-tech.ai/realms/pragmatic-001'
        const realm = await FakeOidcIdp.Create(issuer)
        const signer = await LocalEcSigner.Create()

        const realmServer = await CredentialChainStack.StartRealm(realm, signer, issuer)
        const consoleServer = await CredentialChainStack.StartConsole(realm, issuer)
        return new CredentialChainStack(
            signer,
            issuer,
            CredentialChainStack.UrlOf(realmServer) + '/token',
            CredentialChainStack.UrlOf(consoleServer),
            realmServer,
            consoleServer)
    }

    /** The realm token endpoint: B1-mirror the assertion, then mint a B1-shaped service at+jwt for the resource. */
    private static async StartRealm(realm: FakeOidcIdp, signer: LocalEcSigner, issuer: string): Promise<Server>
    {
        const verifier = new B1AssertionMirror(signer.PublicJwk, ClientId, issuer, () => new Date())
        const server = createServer((req, res) =>
        {
            CredentialChainStack.ReadBody(req).then(async raw =>
            {
                const form = new URLSearchParams(raw)
                const accepted = await verifier.Accepts(form.get('client_assertion') ?? '')
                if (!accepted)
                {
                    CredentialChainStack.Json(res, 401, { error: 'invalid_client' })
                    return
                }
                const resource = form.get('resource') ?? ''
                const token = await realm.MintIdToken({
                    sub: 'service:' + ClientId,
                    aud: resource,
                    azp: ClientId,
                    client_id: ClientId,
                    pragmatic_principal: 'service',
                    roles: ['staff'],
                    app_roles: { [resource]: ['operator.full'] },
                }, { typ: 'at+jwt', expSecondsFromNow: 300 })
                CredentialChainStack.Json(res, 200, { access_token: token, token_type: 'Bearer', expires_in: 300 })
            })
        })
        await CredentialChainStack.Listen(server)
        return server
    }

    /** The console: verify the bearer with B2's real RealmTokenVerifier, then apply the per-path ceiling. */
    private static async StartConsole(realm: FakeOidcIdp, issuer: string): Promise<Server>
    {
        const verifier = new RealmTokenVerifier({
            Issuer: issuer,
            DiscoveryUrl: realm.DiscoveryUrl,
            Audience: [Resource],
            Type: 'at+jwt',
            ClockSkewSeconds: 60,
            Http: new FakeOidcHttpClient(realm),
        })
        const server = createServer((req, res) =>
        {
            CredentialChainStack.ReadBody(req).then(async () =>
            {
                const header = req.headers.authorization
                const bearer = typeof header === 'string' && header.toLowerCase().startsWith('bearer ') ? header.slice('bearer '.length) : ''
                const principal = await verifier.Verify(bearer)
                if (principal === undefined)
                {
                    CredentialChainStack.Json(res, 401, { error: 'invalid_token' })
                    return
                }
                if (req.url === ActionsPath)
                {
                    CredentialChainStack.Json(res, 200, { actions: [{ action: NoneActionId, method: 'POST', pattern: NonePath, ceiling: 'none', level: 'none' }] })
                    return
                }
                if (req.url === AutonomousPath)
                {
                    CredentialChainStack.Json(res, 200, { applied: true, actor: 'agent:' + ClientId })
                    return
                }
                CredentialChainStack.Json(res, 403, { error: 'automation_forbidden', action: NoneActionId, ceiling: 'none' })
            })
        })
        await CredentialChainStack.Listen(server)
        return server
    }

    public async Stop(): Promise<void>
    {
        await new Promise<void>(resolve => this.realmServer.close(() => resolve()))
        await new Promise<void>(resolve => this.consoleServer.close(() => resolve()))
    }

    private static ReadBody(req: IncomingMessage): Promise<string>
    {
        return new Promise(resolve =>
        {
            const chunks: Buffer[] = []
            req.on('data', chunk => chunks.push(chunk as Buffer))
            req.on('end', () => resolve(Buffer.concat(chunks).toString()))
        })
    }

    private static Json(res: ServerResponse, status: number, body: object): void
    {
        res.statusCode = status
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(body))
    }

    private static Listen(server: Server): Promise<void>
    {
        return new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    }

    private static UrlOf(server: Server): string
    {
        return 'http://127.0.0.1:' + (server.address() as AddressInfo).port
    }
}

test('an Autonomous action runs the whole chain and executes (2xx, not refused)', async () =>
{
    const stack = await CredentialChainStack.Start()
    try
    {
        const client = new AutomationClient(
            stack.Signer, ClientId, stack.Issuer, stack.TokenEndpoint, new ConsoleClient(stack.ConsoleBaseUrl))

        const result = await client.Invoke(Resource, 'POST', AutonomousPath, Buffer.from(JSON.stringify({ name: 'acme' })))

        assert.equal(result.Refused, false)
        assert.equal(result.Status, 200)
        assert.deepEqual(result.Body, { applied: true, actor: 'agent:coordinator' })
    }
    finally
    {
        await stack.Stop()
    }
})

test('Get reads the catalogue through the whole credential chain (bearer acquired, parsed body returned)', async () =>
{
    const stack = await CredentialChainStack.Start()
    try
    {
        const client = new AutomationClient(
            stack.Signer, ClientId, stack.Issuer, stack.TokenEndpoint, new ConsoleClient(stack.ConsoleBaseUrl))

        const body = await client.Get(Resource, ActionsPath) as { actions: unknown[] }

        assert.equal(Array.isArray(body.actions), true)
        assert.equal(body.actions.length, 1)
    }
    finally
    {
        await stack.Stop()
    }
})

test('a None action is refused-and-pointed by the server (403 automation_forbidden), relayed verbatim', async () =>
{
    const stack = await CredentialChainStack.Start()
    try
    {
        const client = new AutomationClient(
            stack.Signer, ClientId, stack.Issuer, stack.TokenEndpoint, new ConsoleClient(stack.ConsoleBaseUrl))

        const result = await client.Invoke(Resource, 'POST', NonePath, Buffer.from(JSON.stringify({ id: 't1' })))

        assert.equal(result.Refused, true)
        assert.equal(result.Status, 403)
        assert.equal(result.Ceiling, 'none')
        assert.equal(result.ActionId, NoneActionId)
    }
    finally
    {
        await stack.Stop()
    }
})
