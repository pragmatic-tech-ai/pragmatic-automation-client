import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHash } from 'node:crypto'
import { RealmTokenVerifier } from '@pragmatic-tech-ai/pragmatic-identity-source-oidc'
import { FakeOidcIdp, FakeOidcHttpClient } from '@pragmatic-tech-ai/pragmatic-identity-source-oidc/testing'
import { LocalEcSigner } from '../crypto/local-ec-signer.js'
import { ConsoleClient } from '../console/console-client.js'
import { AutomationClient } from '../automation-client.js'
import { ActConfig, ConsoleKind, ConsoleProfile } from '../act/act-config.js'
import { KmsSettings } from '../credential/kms-settings.js'
import { ApprovalWatcher } from '../act/approval-watcher.js'
import { ActRunner } from '../act/act-runner.js'
import { OutcomeKind } from '../act/act-outcome.js'
import { B1AssertionMirror } from './b1-assertion-mirror.js'

const ClientId = 'coordinator'
const Resource = 'pragmatic-platform-admin'
const ActionId = 'platform.tenants.suspend'
const ActionPattern = '/api/tenants/:id/suspend'
const SuspendPath = '/api/tenants/t1/suspend'

/** The digest C1 binds an approval to: SHA-256 over method, path, sorted query and the body bytes. */
function Digest(method: string, path: string, body: Buffer): string
{
    const prefix = method.toUpperCase() + '\n' + path + '\n' + '' + '\n'
    return createHash('sha256').update(prefix, 'utf8').update(body).digest('hex')
}

interface StoredApproval { Digest: string, Status: string, TicketExpiresAt?: string }

/** A realm (B1-mirror assertion + service-token mint) and a console that gates the Supervised action exactly as C1 does. */
class ActStack
{
    public LastApprovalId = ''
    private approval: StoredApproval | undefined

    private constructor(
        public readonly Signer: LocalEcSigner,
        public readonly Issuer: string,
        public readonly TokenEndpoint: string,
        public readonly ConsoleBaseUrl: string,
        private readonly realmServer: Server,
        private readonly consoleServer: Server)
    {
    }

    public static async Start(): Promise<ActStack>
    {
        const issuer = 'https://login.pragmatic-tech.ai/realms/pragmatic-001'
        const realm = await FakeOidcIdp.Create(issuer)
        const signer = await LocalEcSigner.Create()
        let stack: ActStack
        const realmServer = await ActStack.StartRealm(realm, signer, issuer)
        const consoleServer = createServer((req, res) => stack.Route(req, res, ActStack.Verifier(realm, issuer)))
        await ActStack.Listen(consoleServer)
        stack = new ActStack(signer, issuer, ActStack.UrlOf(realmServer) + '/token', ActStack.UrlOf(consoleServer), realmServer, consoleServer)
        return stack
    }

    private static Verifier(realm: FakeOidcIdp, issuer: string): RealmTokenVerifier
    {
        return new RealmTokenVerifier({
            Issuer: issuer,
            DiscoveryUrl: realm.DiscoveryUrl,
            Audience: [Resource],
            Type: 'at+jwt',
            ClockSkewSeconds: 60,
            Http: new FakeOidcHttpClient(realm),
        })
    }

    private Route(req: IncomingMessage, res: ServerResponse, verifier: RealmTokenVerifier): void
    {
        ActStack.ReadBody(req).then(async body =>
        {
            const header = req.headers.authorization
            const bearer = typeof header === 'string' && header.toLowerCase().startsWith('bearer ') ? header.slice('bearer '.length) : ''
            const principal = await verifier.Verify(bearer)
            if (principal === undefined)
            {
                ActStack.Json(res, 401, { error: 'invalid_token' })
                return
            }
            const url = req.url ?? ''
            if (req.method === 'GET' && url === '/api/automation/actions')
            {
                ActStack.Json(res, 200, { actions: [{ action: ActionId, method: 'POST', pattern: ActionPattern, ceiling: 'supervised', level: 'supervised' }] })
                return
            }
            if (req.method === 'GET' && url.startsWith('/api/automation/approvals/'))
            {
                this.ReadApproval(res)
                return
            }
            if (req.method === 'POST' && url === SuspendPath)
            {
                this.Suspend(req, res, body)
                return
            }
            ActStack.Json(res, 404, { error: 'not_found' })
        })
    }

    /** GET approval: simulate a human approving concurrently — a pending approval is approved on first read. */
    private ReadApproval(res: ServerResponse): void
    {
        if (this.approval === undefined)
        {
            ActStack.Json(res, 404, { error: 'not_found' })
            return
        }
        if (this.approval.Status === 'pending')
        {
            this.approval = { ...this.approval, Status: 'approved', TicketExpiresAt: '2026-12-07T00:00:00.000Z' }
        }
        ActStack.Json(res, 200, {
            id: this.LastApprovalId,
            status: this.approval.Status,
            action: ActionId,
            method: 'POST',
            path: SuspendPath,
            preview: '{}',
            submittedAt: '2026-12-06T00:00:00.000Z',
            expiresAt: '2026-12-13T00:00:00.000Z',
            resolvedBy: 'owner@pragmatic-tech.ai',
            ticketExpiresAt: this.approval.TicketExpiresAt,
        })
    }

    private Suspend(req: IncomingMessage, res: ServerResponse, body: Buffer): void
    {
        const digest = Digest('POST', SuspendPath, body)
        const header = req.headers['pragmatic-approval']
        const approvalId = Array.isArray(header) ? header[0] : header
        if (approvalId === undefined)
        {
            this.LastApprovalId = 'ap_' + Math.random().toString(36).slice(2)
            this.approval = { Digest: digest, Status: 'pending' }
            ActStack.Json(res, 202, { approval: { id: this.LastApprovalId, status: 'pending', action: ActionId, expiresAt: '2026-12-13T00:00:00.000Z' } })
            return
        }
        if (this.approval === undefined || approvalId !== this.LastApprovalId)
        {
            ActStack.Json(res, 409, { error: 'approval_conflict', reason: 'not_found' })
            return
        }
        if (this.approval.Digest !== digest)
        {
            ActStack.Json(res, 409, { error: 'approval_conflict', reason: 'digest' })
            return
        }
        if (this.approval.Status === 'used')
        {
            ActStack.Json(res, 409, { error: 'approval_conflict', reason: 'used' })
            return
        }
        if (this.approval.Status !== 'approved')
        {
            ActStack.Json(res, 409, { error: 'approval_conflict', reason: 'not_approved' })
            return
        }
        this.approval = { ...this.approval, Status: 'used' }
        ActStack.Json(res, 200, { applied: true, actor: 'agent:' + ClientId })
    }

    private static async StartRealm(realm: FakeOidcIdp, signer: LocalEcSigner, issuer: string): Promise<Server>
    {
        const verifier = new B1AssertionMirror(signer.PublicJwk, ClientId, issuer, () => new Date())
        const server = createServer((req, res) =>
        {
            ActStack.ReadBody(req).then(async raw =>
            {
                const form = new URLSearchParams(raw.toString())
                const accepted = await verifier.Accepts(form.get('client_assertion') ?? '')
                if (!accepted)
                {
                    ActStack.Json(res, 401, { error: 'invalid_client' })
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
                ActStack.Json(res, 200, { access_token: token, token_type: 'Bearer', expires_in: 300 })
            })
        })
        await ActStack.Listen(server)
        return server
    }

    public Runner(): ActRunner
    {
        const profile = new ConsoleProfile('platform', ConsoleKind.Platform, this.ConsoleBaseUrl, Resource, this.Issuer, ClientId, 'https://admin.pragmatic-tech.ai')
        const config = new ActConfig(new KmsSettings('p', 'l', 'r', 'k', '1', 'C:/x/key.json'), new Map([['platform', profile]]))
        const client = new AutomationClient(this.Signer, ClientId, this.Issuer, this.TokenEndpoint, new ConsoleClient(this.ConsoleBaseUrl))
        let ms = 0
        const watcherFor = (read: (path: string) => Promise<unknown>): ApprovalWatcher =>
            new ApprovalWatcher(read, async wait => { ms += wait }, () => new Date(ms))
        return new ActRunner(config, async () => client, watcherFor)
    }

    public async Stop(): Promise<void>
    {
        await new Promise<void>(resolve => this.realmServer.close(() => resolve()))
        await new Promise<void>(resolve => this.consoleServer.close(() => resolve()))
    }

    private static ReadBody(req: IncomingMessage): Promise<Buffer>
    {
        return new Promise(resolve =>
        {
            const chunks: Buffer[] = []
            req.on('data', chunk => chunks.push(chunk as Buffer))
            req.on('end', () => resolve(Buffer.concat(chunks)))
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

test('the whole chain: a Supervised action queues, is approved, and redeems to execute exactly once', async () =>
{
    const stack = await ActStack.Start()
    try
    {
        const runner = stack.Runner()
        const body = Buffer.from('{ "reason": "cleanup", "force": true }')

        const outcome = await runner.Invoke('platform', ActionId, new Map([['id', 't1']]), body, { Wait: true, PollMs: 5, TimeoutMs: 900000 })

        assert.equal(outcome.Kind, OutcomeKind.Executed)
        assert.deepEqual(outcome.Body, { applied: true, actor: 'agent:coordinator' })

        const again = await runner.Invoke('platform', ActionId, new Map([['id', 't1']]), body, { Wait: false, ApprovalId: stack.LastApprovalId })
        assert.equal(again.Kind, OutcomeKind.Conflict)
        assert.equal(again.Reason, 'used')
    }
    finally
    {
        await stack.Stop()
    }
})
