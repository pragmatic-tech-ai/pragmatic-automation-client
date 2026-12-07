import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createNetServer, type AddressInfo, type Server as NetServer } from 'node:net'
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
import { B1AssertionMirror } from './b1-assertion-mirror.js'

/** One stored approval the console gates a Supervised redeem against: the request digest and the lifecycle status. */
interface StoredApproval
{
    Digest: string
    Status: string
    Preview: string
    TicketExpiresAt?: string
}

/**
 * A console address that accepts a connection and drops it at once, so every call to it fails fast as a network error
 * (an unreachable console), without the slow connect retries a closed port costs on Windows.
 */
export class DeadConsole
{
    private constructor(private readonly server: NetServer)
    {
    }

    public static async Start(): Promise<DeadConsole>
    {
        const server = createNetServer(socket => socket.destroy())
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
        return new DeadConsole(server)
    }

    public Url(): string
    {
        return 'http://127.0.0.1:' + (this.server.address() as AddressInfo).port
    }

    public async Stop(): Promise<void>
    {
        await new Promise<void>(resolve => this.server.close(() => resolve()))
    }
}

/**
 * A realm (B1-mirror assertion + service-token mint) and a console that gates a Supervised action exactly as C1 does,
 * plus an Autonomous action that executes straight through and a None action the core refuses locally (so the console
 * never sees it). The honest chain — a real `RealmTokenVerifier` over the realm fake — is shared by the CLI e2e test
 * and the MCP adapter test. The console records the exact bearer it received (`LastBearer`) so a leak test can assert
 * the real minted token never surfaces, and the Autonomous action echoes the request body so an executed response can
 * carry caller content. This file lives under `src/tests`, which the build excludes, so it is never shipped.
 */
export class ActStack
{
    public static readonly ConsoleName = 'platform'
    public static readonly SupervisedAction = 'platform.tenants.suspend'
    public static readonly AutonomousAction = 'platform.cache.purge'
    public static readonly NoneAction = 'platform.tenants.delete'

    private static readonly ClientId = 'coordinator'
    private static readonly Resource = 'pragmatic-platform-admin'
    private static readonly Issuer = 'https://login.pragmatic-tech.ai/realms/pragmatic-001'
    private static readonly SuspendPath = '/api/tenants/t1/suspend'
    private static readonly PurgePath = '/api/cache/purge'
    private static readonly DeletePath = '/api/tenants/t1/delete'
    private static readonly ActionsPath = '/api/automation/actions'
    private static readonly ApprovalsPrefix = '/api/automation/approvals/'
    private static readonly ApprovalsListPath = '/api/automation/approvals'
    private static readonly QueryMark = '?'
    private static readonly StatusParam = 'status'
    private static readonly UrlBase = 'http://x'
    private static readonly EchoField = 'echo'
    private static readonly ConsoleUrl = 'https://admin.pragmatic-tech.ai'
    private static readonly SecondConsoleUrl = 'https://ledger.pragmatic-tech.ai'
    private static readonly PostMethod = 'POST'
    private static readonly GetMethod = 'GET'
    private static readonly BearerPrefix = 'bearer '
    private static readonly ApprovalHeader = 'pragmatic-approval'
    private static readonly PendingStatus = 'pending'
    private static readonly ApprovedStatus = 'approved'
    private static readonly UsedStatus = 'used'
    private static readonly Catalogue = {
        actions: [
            { action: ActStack.SupervisedAction, method: 'POST', pattern: '/api/tenants/:id/suspend', ceiling: 'supervised', level: 'supervised' },
            { action: ActStack.AutonomousAction, method: 'POST', pattern: '/api/cache/purge', ceiling: 'autonomous', level: 'autonomous' },
            { action: ActStack.NoneAction, method: 'POST', pattern: '/api/tenants/:id/delete', ceiling: 'none', level: 'none' },
        ],
    }

    public LastApprovalId = ''
    public LastBearer = ''
    public MutatingCalls = 0
    /** The console link the 202 and the approval view carry; undefined emulates an older (0.38) console that sends none. */
    public ApprovalLink: string | undefined = undefined
    /** When true, the own-approvals list answers 403 to the service principal, as an older (0.38) console does. */
    public OwnListForbidden = false
    private approval: StoredApproval | undefined

    private constructor(
        private readonly signer: LocalEcSigner,
        private readonly issuer: string,
        private readonly tokenEndpoint: string,
        private readonly consoleBaseUrl: string,
        private readonly realmServer: Server,
        private readonly consoleServer: Server)
    {
    }

    /** Start the realm + console over the honest chain (real `RealmTokenVerifier` over the realm fake). */
    public static async Start(): Promise<ActStack>
    {
        const S = ActStack
        const realm = await FakeOidcIdp.Create(S.Issuer)
        const signer = await LocalEcSigner.Create()
        let stack: ActStack
        const realmServer = await S.StartRealm(realm, signer)
        const consoleServer = createServer((req, res) => stack.Route(req, res, S.Verifier(realm)))
        await S.Listen(consoleServer)
        stack = new ActStack(signer, S.Issuer, S.UrlOf(realmServer) + '/token', S.UrlOf(consoleServer), realmServer, consoleServer)
        return stack
    }

    /**
     * An `ActRunner` over this stack: the real credential/transport client and a test clock, so no wait ever sleeps.
     * `secondConsole`, when given, adds a second configured console (its own name, same backend) so a filtered
     * `list_actions` can be proven to scope the `consoles` listing to the requested console.
     */
    public Runner(secondConsole?: string): ActRunner
    {
        const S = ActStack
        const profile = new ConsoleProfile(S.ConsoleName, ConsoleKind.Platform, this.consoleBaseUrl, S.Resource, this.issuer, S.ClientId, S.ConsoleUrl)
        const consoles = new Map([[S.ConsoleName, profile]])
        if (secondConsole !== undefined)
        {
            consoles.set(secondConsole, new ConsoleProfile(secondConsole, ConsoleKind.Platform, this.consoleBaseUrl, S.Resource, this.issuer, S.ClientId, S.SecondConsoleUrl))
        }
        const config = new ActConfig(new KmsSettings('p', 'l', 'r', 'k', '1', 'C:/x/key.json'), consoles)
        const client = new AutomationClient(this.signer, S.ClientId, this.issuer, this.tokenEndpoint, new ConsoleClient(this.consoleBaseUrl))
        let ms = 0
        const watcherFor = (read: (path: string) => Promise<unknown>): ApprovalWatcher =>
            new ApprovalWatcher(read, async wait => { ms += wait }, () => new Date(ms))
        return new ActRunner(config, async () => client, watcherFor)
    }

    /**
     * A runner over several named consoles. Each entry is a stack (its own realm and console) or a bare base URL (a
     * console with no stack, e.g. a `DeadConsole`), which borrows the first stack's realm for its token. Each console
     * points the owner at its own console URL. Used to prove a mixed fleet lists per console.
     */
    public static FleetRunner(entries: ReadonlyArray<readonly [string, ActStack | string]>): ActRunner
    {
        const S = ActStack
        const realm = entries.map(e => e[1]).find((e): e is ActStack => e instanceof ActStack)!
        const consoles = new Map<string, ConsoleProfile>()
        const clients = new Map<string, AutomationClient>()
        for (const [name, target] of entries)
        {
            const stack = target instanceof ActStack ? target : realm
            const baseUrl = target instanceof ActStack ? target.consoleBaseUrl : target
            consoles.set(name, new ConsoleProfile(name, ConsoleKind.Platform, baseUrl, S.Resource, stack.issuer, S.ClientId, S.ConsoleUrl))
            clients.set(name, new AutomationClient(stack.signer, S.ClientId, stack.issuer, stack.tokenEndpoint, new ConsoleClient(baseUrl)))
        }
        const config = new ActConfig(new KmsSettings('p', 'l', 'r', 'k', '1', 'C:/x/key.json'), consoles)
        let ms = 0
        const watcherFor = (read: (path: string) => Promise<unknown>): ApprovalWatcher =>
            new ApprovalWatcher(read, async wait => { ms += wait }, () => new Date(ms))
        return new ActRunner(config, async profile => clients.get(profile.Name)!, watcherFor)
    }

    public async Stop(): Promise<void>
    {
        await new Promise<void>(resolve => this.realmServer.close(() => resolve()))
        await new Promise<void>(resolve => this.consoleServer.close(() => resolve()))
    }

    private static Verifier(realm: FakeOidcIdp): RealmTokenVerifier
    {
        return new RealmTokenVerifier({
            Issuer: ActStack.Issuer,
            DiscoveryUrl: realm.DiscoveryUrl,
            Audience: [ActStack.Resource],
            Type: 'at+jwt',
            ClockSkewSeconds: 60,
            Http: new FakeOidcHttpClient(realm),
        })
    }

    private Route(req: IncomingMessage, res: ServerResponse, verifier: RealmTokenVerifier): void
    {
        const S = ActStack
        S.ReadBody(req).then(async body =>
        {
            const header = req.headers.authorization
            const bearer = typeof header === 'string' && header.toLowerCase().startsWith(S.BearerPrefix) ? header.slice(S.BearerPrefix.length) : ''
            this.LastBearer = bearer
            const principal = await verifier.Verify(bearer)
            if (principal === undefined)
            {
                S.Json(res, 401, { error: 'invalid_token' })
                return
            }
            const url = req.url ?? ''
            if (req.method === S.GetMethod && (url === S.ApprovalsListPath || url.startsWith(S.ApprovalsListPath + S.QueryMark)))
            {
                this.ListApprovals(res, new URL(url, S.UrlBase).searchParams.get(S.StatusParam))
                return
            }
            if (req.method === S.GetMethod && url === S.ActionsPath)
            {
                S.Json(res, 200, S.Catalogue)
                return
            }
            if (req.method === S.GetMethod && url.startsWith(S.ApprovalsPrefix))
            {
                this.ReadApproval(res)
                return
            }
            if (req.method === S.PostMethod && url === S.SuspendPath)
            {
                this.Suspend(req, res, body)
                return
            }
            if (req.method === S.PostMethod && url === S.PurgePath)
            {
                this.Purge(res, body)
                return
            }
            if (req.method === S.PostMethod && url === S.DeletePath)
            {
                this.Delete(res)
                return
            }
            S.Json(res, 404, { error: 'not_found' })
        })
    }

    /** An Autonomous action: executes straight through (no approval), echoing the caller's body in the response. */
    private Purge(res: ServerResponse, body: Buffer): void
    {
        const S = ActStack
        this.MutatingCalls += 1
        const echo = body.length > 0 ? JSON.parse(body.toString('utf8')) : undefined
        S.Json(res, 200, { applied: true, actor: 'agent:' + S.ClientId, [S.EchoField]: echo })
    }

    /** A None action the core refuses locally; the console must never see it — if it does, the counter proves the leak. */
    private Delete(res: ServerResponse): void
    {
        this.MutatingCalls += 1
        ActStack.Json(res, 200, { applied: true, actor: 'agent:' + ActStack.ClientId })
    }

    /** GET approval: simulate a human approving concurrently — a pending approval is approved on first read. */
    private ReadApproval(res: ServerResponse): void
    {
        const S = ActStack
        if (this.approval === undefined)
        {
            S.Json(res, 404, { error: 'not_found' })
            return
        }
        if (this.approval.Status === S.PendingStatus)
        {
            this.approval = { ...this.approval, Status: S.ApprovedStatus, TicketExpiresAt: '2026-12-07T00:00:00.000Z' }
        }
        S.Json(res, 200, this.View(this.approval))
    }

    /**
     * GET the caller's own approvals (shared 0.39): `{ approvals: [<view>] }`, filtered by `status` — or the 403 an
     * older console answers a service principal. Reading the list never resolves anything.
     */
    private ListApprovals(res: ServerResponse, status: string | null): void
    {
        const S = ActStack
        if (this.OwnListForbidden)
        {
            S.Json(res, 403, { error: 'forbidden' })
            return
        }
        const all = this.approval === undefined ? [] : [this.approval]
        S.Json(res, 200, { approvals: all.filter(a => status === null || a.Status === status).map(a => this.View(a)) })
    }

    /** The server's approval view, as C1/F1 serialise it — including the preview (the request body) the client must drop. */
    private View(approval: StoredApproval): Record<string, unknown>
    {
        const S = ActStack
        return {
            id: this.LastApprovalId,
            status: approval.Status,
            action: S.SupervisedAction,
            method: S.PostMethod,
            path: S.SuspendPath,
            preview: approval.Preview,
            submittedAt: '2026-12-06T00:00:00.000Z',
            expiresAt: '2026-12-13T00:00:00.000Z',
            resolvedBy: 'owner@pragmatic-tech.ai',
            ticketExpiresAt: approval.TicketExpiresAt,
            link: this.ApprovalLink,
        }
    }

    private Suspend(req: IncomingMessage, res: ServerResponse, body: Buffer): void
    {
        const S = ActStack
        this.MutatingCalls += 1
        const digest = S.Digest(S.PostMethod, S.SuspendPath, body)
        const header = req.headers[S.ApprovalHeader]
        const approvalId = Array.isArray(header) ? header[0] : header
        if (approvalId === undefined)
        {
            this.LastApprovalId = 'ap_' + Math.random().toString(36).slice(2)
            this.approval = { Digest: digest, Status: S.PendingStatus, Preview: body.toString('utf8') }
            S.Json(res, 202, { approval: { id: this.LastApprovalId, status: S.PendingStatus, action: S.SupervisedAction, expiresAt: '2026-12-13T00:00:00.000Z', link: this.ApprovalLink } })
            return
        }
        if (this.approval === undefined || approvalId !== this.LastApprovalId)
        {
            S.Json(res, 409, { error: 'approval_conflict', reason: 'not_found' })
            return
        }
        if (this.approval.Digest !== digest)
        {
            S.Json(res, 409, { error: 'approval_conflict', reason: 'digest' })
            return
        }
        if (this.approval.Status === S.UsedStatus)
        {
            S.Json(res, 409, { error: 'approval_conflict', reason: 'used' })
            return
        }
        if (this.approval.Status !== S.ApprovedStatus)
        {
            S.Json(res, 409, { error: 'approval_conflict', reason: 'not_approved' })
            return
        }
        this.approval = { ...this.approval, Status: S.UsedStatus }
        S.Json(res, 200, { applied: true, actor: 'agent:' + S.ClientId })
    }

    private static async StartRealm(realm: FakeOidcIdp, signer: LocalEcSigner): Promise<Server>
    {
        const S = ActStack
        const verifier = new B1AssertionMirror(signer.PublicJwk, S.ClientId, S.Issuer, () => new Date())
        const server = createServer((req, res) =>
        {
            S.ReadBody(req).then(async raw =>
            {
                const form = new URLSearchParams(raw.toString())
                const accepted = await verifier.Accepts(form.get('client_assertion') ?? '')
                if (!accepted)
                {
                    S.Json(res, 401, { error: 'invalid_client' })
                    return
                }
                const resource = form.get('resource') ?? ''
                const token = await realm.MintIdToken({
                    sub: 'service:' + S.ClientId,
                    aud: resource,
                    azp: S.ClientId,
                    client_id: S.ClientId,
                    pragmatic_principal: 'service',
                    roles: ['staff'],
                    app_roles: { [resource]: ['operator.full'] },
                }, { typ: 'at+jwt', expSecondsFromNow: 300 })
                S.Json(res, 200, { access_token: token, token_type: 'Bearer', expires_in: 300 })
            })
        })
        await S.Listen(server)
        return server
    }

    /** The digest C1 binds an approval to: SHA-256 over method, path, sorted query and the body bytes. */
    private static Digest(method: string, path: string, body: Buffer): string
    {
        const prefix = method.toUpperCase() + '\n' + path + '\n' + '' + '\n'
        return createHash('sha256').update(prefix, 'utf8').update(body).digest('hex')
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
