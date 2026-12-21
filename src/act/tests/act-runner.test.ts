import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { HttpResponse } from '../../http/http-response.js'
import type { IHttpTransport } from '../../http/http-transport.js'
import { LocalEcSigner } from '../../crypto/local-ec-signer.js'
import { ConsoleClient } from '../../console/console-client.js'
import { AutomationClient } from '../../automation-client.js'
import { ActConfig, ConsoleKind, ConsoleProfile } from '../act-config.js'
import { KmsSettings } from '../../credential/kms-settings.js'
import { ApprovalWatcher, ApprovalState, ApprovalStates } from '../approval-watcher.js'
import { ActRunner } from '../act-runner.js'
import { ActOutcome, OutcomeKind } from '../act-outcome.js'
import { ActUsageError } from '../act-usage-error.js'

const Resource = 'pragmatic-platform-admin'
const BaseUrl = 'http://console.test'
const ConsoleUrl = 'https://admin.pragmatic-tech.ai'
const ActionsPath = '/api/automation/actions'

interface Reply { status: number, body: unknown }

/** A fake console transport: answers the token exchange, the catalogue GET, the approval GET, and delegates mutating routes to OnAction. Records every console send. */
class FakeConsole implements IHttpTransport
{
    public readonly Sends: Array<{ Method: string, Path: string, Body: Uint8Array | undefined, Approval: string | undefined }> = []
    public readonly ListQueries: string[] = []
    public Approval: unknown = undefined
    /** The own-approvals list answer (`GET /api/automation/approvals`): its status and body. */
    public ListStatus = 200
    public ListBody: unknown = { approvals: [] }
    /** When true, every console send fails as a network error (an unreachable console). */
    public Unreachable = false
    /** When set, the own-list answer waits for it: lets a test prove two consoles are listed concurrently. */
    public ListHold: Promise<void> | undefined = undefined
    /** Resolves once this console has received its own-list request. */
    public readonly ListSeen: Promise<void>
    private markListSeen: () => void = () => {}
    public CatalogueStatus = 200
    /** When set, the catalogue answer waits for it: lets a test prove two consoles are fetched concurrently. */
    public CatalogueHold: Promise<void> | undefined = undefined
    /** Resolves once this console has received its catalogue request. */
    public readonly CatalogueSeen: Promise<void>
    private markSeen: () => void = () => {}
    public OnAction: (method: string, path: string, body: Uint8Array | undefined, approval: string | undefined) => Reply = () => ({ status: 500, body: {} })

    public constructor(private catalogue: readonly unknown[])
    {
        this.CatalogueSeen = new Promise<void>(resolve => { this.markSeen = resolve })
        this.ListSeen = new Promise<void>(resolve => { this.markListSeen = resolve })
    }

    /** Simulates an action deployed to the console after a catalogue was fetched: the next fetch sees the added entry. */
    public Deploy(entry: unknown): void
    {
        this.catalogue = [...this.catalogue, entry]
    }

    /** How many catalogue reads (`GET /api/automation/actions`) this console has served. */
    public CatalogueFetches(): number
    {
        return this.Sends.filter(s => s.Path === ActionsPath).length
    }

    public async PostForm(): Promise<HttpResponse>
    {
        return new HttpResponse(200, { access_token: 'svc-token', token_type: 'Bearer', expires_in: 300 })
    }

    public async Send(method: string, url: string, body: Uint8Array | undefined, _bearer: string, headers?: ReadonlyMap<string, string>): Promise<HttpResponse>
    {
        if (this.Unreachable)
        {
            throw new TypeError('fetch failed')
        }
        const parsed = new URL(url)
        const path = parsed.pathname
        const approval = headers?.get('Pragmatic-Approval')
        this.Sends.push({ Method: method, Path: path, Body: body, Approval: approval })
        if (method === 'GET' && path === '/api/automation/approvals')
        {
            this.ListQueries.push(parsed.search)
            this.markListSeen()
            if (this.ListHold !== undefined)
            {
                await this.ListHold
            }
            return new HttpResponse(this.ListStatus, this.ListBody)
        }
        if (method === 'GET' && path === ActionsPath)
        {
            this.markSeen()
            if (this.CatalogueHold !== undefined)
            {
                await this.CatalogueHold
            }
            return this.CatalogueStatus === 200 ? new HttpResponse(200, { actions: this.catalogue }) : new HttpResponse(this.CatalogueStatus, { error: 'x' })
        }
        if (method === 'GET' && path.startsWith('/api/automation/approvals/'))
        {
            return this.Approval === undefined ? new HttpResponse(404, { error: 'not_found' }) : new HttpResponse(200, this.Approval)
        }
        const reply = this.OnAction(method, path, body, approval ?? undefined)
        return new HttpResponse(reply.status, reply.body)
    }

    public ActionSends(): Array<{ Method: string, Path: string, Body: Uint8Array | undefined, Approval: string | undefined }>
    {
        return this.Sends.filter(s => s.Path !== ActionsPath && !s.Path.startsWith('/api/automation/approvals/'))
    }
}

function Profile(kind: ConsoleKind): ConsoleProfile
{
    return new ConsoleProfile('platform', kind, BaseUrl, Resource, 'https://login.pragmatic-tech.ai/realms/pragmatic-001', 'coordinator', ConsoleUrl)
}

async function BuildRunner(fake: FakeConsole, kind: ConsoleKind = ConsoleKind.Platform): Promise<ActRunner>
{
    const signer = await LocalEcSigner.Create()
    const kms = new KmsSettings('p', 'l', 'r', 'k', '1', 'C:/x/key.json')
    const config = new ActConfig(kms, new Map([['platform', Profile(kind)]]))
    const client = new AutomationClient(signer, 'coordinator', 'https://login.test', 'https://login.test/token', new ConsoleClient(BaseUrl, fake), () => new Date(), fake)
    let ms = 0
    const watcherFor = (read: (path: string) => Promise<unknown>): ApprovalWatcher =>
        new ApprovalWatcher(read, async wait => { ms += wait }, () => new Date(ms))
    return new ActRunner(config, async () => client, watcherFor)
}

const SuspendEntry = { action: 'platform.tenants.suspend', method: 'POST', pattern: '/api/tenants/:id/suspend', ceiling: 'supervised', level: 'supervised' }
const ResumeEntry = { action: 'platform.tenants.resume', method: 'POST', pattern: '/api/tenants/:id/resume', ceiling: 'autonomous', level: 'autonomous' }
const DeleteEntry = { action: 'platform.tenants.delete', method: 'POST', pattern: '/api/tenants/:id/delete', ceiling: 'none', level: 'none' }

function PendingView(expiresAt = '2026-12-13T00:00:00.000Z'): unknown
{
    return { id: 'ap_1', status: 'pending', action: 'platform.tenants.suspend', method: 'POST', path: '/api/tenants/t1/suspend', preview: '{}', submittedAt: '2026-12-06T00:00:00.000Z', expiresAt }
}

test('an Autonomous action executes and surfaces the body', async () =>
{
    const fake = new FakeConsole([ResumeEntry])
    fake.OnAction = () => ({ status: 200, body: { applied: true } })
    const runner = await BuildRunner(fake)

    const outcome = await runner.Invoke('platform', 'platform.tenants.resume', new Map([['id', 't1']]), undefined, { Wait: false })

    assert.equal(outcome.Kind, OutcomeKind.Executed)
    assert.equal(outcome.Status, 200)
    assert.deepEqual(outcome.Body, { applied: true })
    assert.equal(outcome.Local, false)
})

test('a local None action is refused without any action call', async () =>
{
    const fake = new FakeConsole([DeleteEntry])
    fake.OnAction = () => ({ status: 200, body: { oops: true } })
    const runner = await BuildRunner(fake)

    const outcome = await runner.Invoke('platform', 'platform.tenants.delete', new Map([['id', 't1']]), undefined, { Wait: false })

    assert.equal(outcome.Kind, OutcomeKind.Refused)
    assert.equal(outcome.Local, true)
    assert.equal(outcome.Reason, 'ceiling')
    assert.equal(fake.ActionSends().length, 0)
})

test('a stale local Supervised with a server 403 setting is refused with that reason (exit-2 class)', async () =>
{
    const fake = new FakeConsole([SuspendEntry])
    fake.OnAction = () => ({ status: 403, body: { error: 'automation_forbidden', action: 'platform.tenants.suspend', ceiling: 'supervised', reason: 'setting' } })
    const runner = await BuildRunner(fake)

    const outcome = await runner.Invoke('platform', 'platform.tenants.suspend', new Map([['id', 't1']]), undefined, { Wait: false })

    assert.equal(outcome.Kind, OutcomeKind.Refused)
    assert.equal(outcome.Local, false)
    assert.equal(outcome.Reason, 'setting')
    assert.equal(outcome.ServerAction, 'platform.tenants.suspend')
})

test('a 202 with Wait false is queued, carrying the approval id', async () =>
{
    const fake = new FakeConsole([SuspendEntry])
    fake.OnAction = () => ({ status: 202, body: { approval: { id: 'ap_1', status: 'pending', action: 'platform.tenants.suspend', expiresAt: '2026-12-13T00:00:00.000Z' } } })
    const runner = await BuildRunner(fake)

    const outcome = await runner.Invoke('platform', 'platform.tenants.suspend', new Map([['id', 't1']]), undefined, { Wait: false })

    assert.equal(outcome.Kind, OutcomeKind.Queued)
    assert.equal(outcome.Approval?.Id, 'ap_1')
    assert.equal(outcome.ServerAction, 'platform.tenants.suspend')
})

test('a 202 with a link carries it on the outcome approval and as the place to approve', async () =>
{
    const link = 'https://admin.pragmatic-tech.ai/approvals/ap_1'
    const fake = new FakeConsole([SuspendEntry])
    fake.OnAction = () => ({ status: 202, body: { approval: { id: 'ap_1', status: 'pending', action: 'platform.tenants.suspend', expiresAt: '2026-12-13T00:00:00.000Z', link } } })
    const runner = await BuildRunner(fake)

    const outcome = await runner.Invoke('platform', 'platform.tenants.suspend', new Map([['id', 't1']]), undefined, { Wait: false })

    assert.equal(outcome.Kind, OutcomeKind.Queued)
    assert.equal(outcome.Approval?.Link, link)
    assert.equal((outcome.ToJson().approval as Record<string, unknown>).link, link)
    assert.equal(outcome.ApproveAt(), link)
})

test('a 202 without a link (an older console) is still queued and points at the console URL plus the approval id', async () =>
{
    const fake = new FakeConsole([SuspendEntry])
    fake.OnAction = () => ({ status: 202, body: { approval: { id: 'ap_1', status: 'pending', action: 'platform.tenants.suspend', expiresAt: '2026-12-13T00:00:00.000Z' } } })
    const runner = await BuildRunner(fake)

    const outcome = await runner.Invoke('platform', 'platform.tenants.suspend', new Map([['id', 't1']]), undefined, { Wait: false })

    assert.equal(outcome.Kind, OutcomeKind.Queued)
    assert.equal(outcome.Approval?.Link, undefined)
    assert.equal('link' in (outcome.ToJson().approval as Record<string, unknown>), false)
    const at = outcome.ApproveAt() ?? ''
    assert.ok(at.includes(ConsoleUrl) && at.includes('ap_1'), at)
    assert.equal(at.includes('undefined'), false)
    assert.equal(JSON.stringify(outcome.ToJson()).includes('undefined'), false)
})

test('ApproveAt is undefined for an outcome that carries no approval', () =>
{
    assert.equal(ActOutcome.Executed('platform', ConsoleUrl, 'platform.tenants.resume', 200, {}).ApproveAt(), undefined)
})

test('a 202 with Wait that times out keeps the 202 link on the queued outcome', async () =>
{
    const link = 'https://admin.pragmatic-tech.ai/approvals/ap_1'
    const fake = new FakeConsole([SuspendEntry])
    fake.Approval = PendingView()
    fake.OnAction = () => ({ status: 202, body: { approval: { id: 'ap_1', status: 'pending', action: 'platform.tenants.suspend', expiresAt: '2026-12-13T00:00:00.000Z', link } } })
    const runner = await BuildRunner(fake)

    const outcome = await runner.Invoke('platform', 'platform.tenants.suspend', new Map([['id', 't1']]), undefined, { Wait: true, PollMs: 5, TimeoutMs: 12 })

    assert.equal(outcome.Kind, OutcomeKind.Queued)
    assert.equal(outcome.Approval?.Link, link)
})

test('a 202 with Wait, then approved, redeems exactly once with the header and a byte-identical body, then executes', async () =>
{
    const fake = new FakeConsole([SuspendEntry])
    fake.Approval = { ...PendingView() as object, status: 'approved', ticketExpiresAt: '2026-12-07T00:00:00.000Z' }
    fake.OnAction = (_m, _p, _b, approval) =>
        approval === undefined
            ? ({ status: 202, body: { approval: { id: 'ap_1', status: 'pending', action: 'platform.tenants.suspend', expiresAt: '2026-12-13T00:00:00.000Z' } } })
            : ({ status: 200, body: { applied: true } })
    const runner = await BuildRunner(fake)

    const body = Buffer.from('{"reason":"cleanup"}')
    const outcome = await runner.Invoke('platform', 'platform.tenants.suspend', new Map([['id', 't1']]), body, { Wait: true, PollMs: 5, TimeoutMs: 900000 })

    assert.equal(outcome.Kind, OutcomeKind.Executed)
    const actionSends = fake.ActionSends()
    assert.equal(actionSends.length, 2)
    assert.equal(actionSends[0].Approval, undefined)
    assert.equal(actionSends[1].Approval, 'ap_1')
    assert.equal(Buffer.compare(Buffer.from(actionSends[0].Body!), Buffer.from(actionSends[1].Body!)), 0)
})

test('a 202 with Wait, then refused, is approval-refused carrying resolvedBy and reason', async () =>
{
    const fake = new FakeConsole([SuspendEntry])
    fake.Approval = { ...PendingView() as object, status: 'refused', resolvedBy: 'owner@pragmatic-tech.ai', reason: 'not now', resolvedAt: '2026-12-06T01:00:00.000Z' }
    fake.OnAction = () => ({ status: 202, body: { approval: { id: 'ap_1', status: 'pending', action: 'platform.tenants.suspend', expiresAt: '2026-12-13T00:00:00.000Z' } } })
    const runner = await BuildRunner(fake)

    const outcome = await runner.Invoke('platform', 'platform.tenants.suspend', new Map([['id', 't1']]), undefined, { Wait: true, PollMs: 5, TimeoutMs: 900000 })

    assert.equal(outcome.Kind, OutcomeKind.ApprovalRefused)
    assert.equal(outcome.Approval?.ResolvedBy, 'owner@pragmatic-tech.ai')
    assert.equal(outcome.Reason, 'not now')
    assert.equal(fake.ActionSends().length, 1)
})

test('a 202 with Wait, then expired, is approval-expired', async () =>
{
    const fake = new FakeConsole([SuspendEntry])
    fake.Approval = { ...PendingView() as object, status: 'expired' }
    fake.OnAction = () => ({ status: 202, body: { approval: { id: 'ap_1', status: 'pending', action: 'platform.tenants.suspend', expiresAt: '2026-12-13T00:00:00.000Z' } } })
    const runner = await BuildRunner(fake)

    const outcome = await runner.Invoke('platform', 'platform.tenants.suspend', new Map([['id', 't1']]), undefined, { Wait: true, PollMs: 5, TimeoutMs: 900000 })

    assert.equal(outcome.Kind, OutcomeKind.ApprovalExpired)
    assert.equal(fake.ActionSends().length, 1)
})

test('a 202 with Wait that stays pending past the timeout is returned as queued, carrying the 202 approval id', async () =>
{
    const fake = new FakeConsole([SuspendEntry])
    fake.Approval = PendingView()
    fake.OnAction = () => ({ status: 202, body: { approval: { id: 'ap_1', status: 'pending', action: 'platform.tenants.suspend', expiresAt: '2026-12-13T00:00:00.000Z' } } })
    const runner = await BuildRunner(fake)

    const outcome = await runner.Invoke('platform', 'platform.tenants.suspend', new Map([['id', 't1']]), undefined, { Wait: true, PollMs: 5, TimeoutMs: 12 })

    assert.equal(outcome.Kind, OutcomeKind.Queued)
    assert.equal(outcome.Approval?.Id, 'ap_1')
    assert.equal(fake.ActionSends().length, 1)
})

test('a redeem with a stale approval id gets 409 used and maps to a conflict', async () =>
{
    const fake = new FakeConsole([SuspendEntry])
    fake.OnAction = () => ({ status: 409, body: { error: 'approval_conflict', reason: 'used' } })
    const runner = await BuildRunner(fake)

    const outcome = await runner.Invoke('platform', 'platform.tenants.suspend', new Map([['id', 't1']]), Buffer.from('{"reason":"x"}'), { Wait: false, ApprovalId: 'ap_old' })

    assert.equal(outcome.Kind, OutcomeKind.Conflict)
    assert.equal(outcome.Reason, 'used')
})

test('a requested variant id and the id the server resolves are both reported', async () =>
{
    const InviteEntry = { action: 'ledger.admin.invite', method: 'POST', pattern: '/api/admins', ceiling: 'autonomous', level: 'autonomous' }
    const fake = new FakeConsole([InviteEntry])
    fake.OnAction = () => ({ status: 403, body: { error: 'automation_forbidden', action: 'ledger.admin.bind-subject', ceiling: 'none', reason: 'ceiling' } })
    const runner = await BuildRunner(fake, ConsoleKind.Ledger)

    const outcome = await runner.Invoke('platform', 'ledger.admin.invite', new Map(), Buffer.from('{"subject":"svc"}'), { Wait: false })

    assert.equal(outcome.Kind, OutcomeKind.Refused)
    assert.equal(outcome.RequestedAction, 'ledger.admin.invite')
    assert.equal(outcome.ServerAction, 'ledger.admin.bind-subject')
})

test('an unknown console throws an ActUsageError', async () =>
{
    const fake = new FakeConsole([SuspendEntry])
    const runner = await BuildRunner(fake)

    await assert.rejects(() => runner.Invoke('nope', 'platform.tenants.suspend', new Map(), undefined, { Wait: false }), ActUsageError)
})

test('an unknown action throws an ActUsageError naming near matches', async () =>
{
    const fake = new FakeConsole([SuspendEntry, ResumeEntry])
    const runner = await BuildRunner(fake)

    await assert.rejects(
        () => runner.Invoke('platform', 'platform.tenants.obliterate', new Map(), undefined, { Wait: false }),
        (err: unknown) => err instanceof ActUsageError && err.message.includes('platform.tenants.suspend'))
})

test('invoke refetches the catalogue when the action is absent from the cached copy, so a just-deployed action is callable without a restart', async () =>
{
    const fake = new FakeConsole([ResumeEntry])
    fake.OnAction = () => ({ status: 200, body: { applied: true } })
    const runner = await BuildRunner(fake)

    // Prime the cache with a catalogue that does not yet carry the action.
    await runner.Invoke('platform', 'platform.tenants.resume', new Map([['id', 't1']]), undefined, { Wait: false })
    const primed = fake.CatalogueFetches()
    // The action is deployed to the console after the cache was primed (e.g. a control-plane self-upgrade).
    fake.Deploy(SuspendEntry)

    const outcome = await runner.Invoke('platform', 'platform.tenants.suspend', new Map([['id', 't1']]), undefined, { Wait: false })

    assert.equal(outcome.Kind, OutcomeKind.Executed)
    // Exactly one refetch was triggered by the cache miss — not a refetch on every call.
    assert.equal(fake.CatalogueFetches(), primed + 1)
})

test('a genuinely unknown action refetches once then still throws, and does not refetch again on a later call', async () =>
{
    const fake = new FakeConsole([ResumeEntry])
    const runner = await BuildRunner(fake)

    await runner.Catalogue('platform')
    const primed = fake.CatalogueFetches()

    await assert.rejects(() => runner.Invoke('platform', 'platform.tenants.obliterate', new Map(), undefined, { Wait: false }), ActUsageError)
    assert.equal(fake.CatalogueFetches(), primed + 1)
})

test('ActOutcome.ToJson is camelCase and omits undefined values', () =>
{
    const outcome = ActOutcome.Executed('platform', ConsoleUrl, 'platform.tenants.resume', 200, { applied: true })
    const json = outcome.ToJson()

    assert.equal(json.kind, 'executed')
    assert.equal(json.console, 'platform')
    assert.equal(json.requestedAction, 'platform.tenants.resume')
    assert.equal(json.consoleUrl, ConsoleUrl)
    assert.equal(json.local, false)
    assert.equal('serverAction' in json, false)
    assert.equal('reason' in json, false)
    assert.deepEqual(json.body, { applied: true })
})

test('Approval reads one approval view through the console', async () =>
{
    const fake = new FakeConsole([SuspendEntry])
    fake.Approval = PendingView()
    const runner = await BuildRunner(fake)

    const view = await runner.Approval('platform', 'ap_1')

    assert.equal(view.Id, 'ap_1')
    assert.equal(view.ActionId, 'platform.tenants.suspend')
})

/** Any number of named fake consoles behind one runner (config order = the order given). */
class FleetFixture
{
    public readonly Fakes = new Map<string, FakeConsole>()

    public constructor(names: readonly string[])
    {
        for (const name of names)
        {
            this.Fakes.set(name, new FakeConsole([SuspendEntry]))
        }
    }

    public Fake(name: string): FakeConsole
    {
        return this.Fakes.get(name)!
    }

    public async Runner(): Promise<ActRunner>
    {
        const signer = await LocalEcSigner.Create()
        const kms = new KmsSettings('p', 'l', 'r', 'k', '1', 'C:/x/key.json')
        const profiles = [...this.Fakes.keys()].map(name => [name, new ConsoleProfile(name, ConsoleKind.Platform, BaseUrl, Resource, 'https://login.pragmatic-tech.ai/realms/pragmatic-001', 'coordinator', ConsoleUrl)] as const)
        const config = new ActConfig(kms, new Map(profiles))
        const clientFor = async (p: ConsoleProfile): Promise<AutomationClient> =>
        {
            const fake = this.Fake(p.Name)
            return new AutomationClient(signer, 'coordinator', 'https://login.test', 'https://login.test/token', new ConsoleClient(BaseUrl, fake), () => new Date(), fake)
        }
        let ms = 0
        const watcherFor = (read: (path: string) => Promise<unknown>): ApprovalWatcher =>
            new ApprovalWatcher(read, async wait => { ms += wait }, () => new Date(ms))
        return new ActRunner(config, clientFor, watcherFor)
    }

    /** One own-list entry as the console serialises it — including a preview the client must drop. */
    public static OwnView(id: string, status: string, extra: Record<string, unknown> = {}): Record<string, unknown>
    {
        return { id, status, action: 'platform.tenants.suspend', method: 'POST', path: '/api/tenants/t1/suspend', preview: '{"code":"SECRET-PREVIEW"}', submittedAt: '2026-12-06T00:00:00.000Z', expiresAt: '2026-12-13T00:00:00.000Z', ...extra }
    }

    public TotalSends(): number
    {
        return [...this.Fakes.values()].reduce((sum, f) => sum + f.Sends.length, 0)
    }
}

test('Approvals across three consoles: one 403 (older console) and one unreachable become error entries; the third is listed', async () =>
{
    const fleet = new FleetFixture(['old', 'down', 'new'])
    fleet.Fake('old').ListStatus = 403
    fleet.Fake('old').ListBody = { error: 'forbidden' }
    fleet.Fake('down').Unreachable = true
    fleet.Fake('new').ListBody = { approvals: [
        FleetFixture.OwnView('ap_1', 'approved', { resolvedBy: 'owner@pragmatic-tech.ai', resolvedAt: '2026-12-06T02:00:00.000Z', ticketExpiresAt: '2026-12-07T00:00:00.000Z', link: 'https://admin.pragmatic-tech.ai/approvals/ap_1' }),
        FleetFixture.OwnView('ap_2', 'pending'),
    ] }
    const runner = await fleet.Runner()

    const listing = await runner.Approvals()

    assert.deepEqual(listing.Approvals.map(a => a.Console + ':' + a.Approval.Id + ':' + a.Approval.State), ['new:ap_1:approved', 'new:ap_2:pending'])
    const first = listing.Approvals[0].Approval
    assert.equal(first.Link, 'https://admin.pragmatic-tech.ai/approvals/ap_1')
    assert.equal(first.SubmittedAt?.toISOString(), '2026-12-06T00:00:00.000Z')
    assert.equal(first.ResolvedAt?.toISOString(), '2026-12-06T02:00:00.000Z')
    assert.equal(JSON.stringify(first.ToJson()).includes('SECRET-PREVIEW'), false)
    assert.equal('preview' in first.ToJson(), false)
    assert.deepEqual(listing.Errors.map(e => e.Console), ['old', 'down'])
    assert.equal(listing.Errors[0].Error, 'ConsoleCallError: ConsoleClient: unexpected console status 403')
    assert.equal(listing.Errors[1].Error, 'TypeError: fetch failed')
    for (const error of listing.Errors)
    {
        assert.deepEqual(Object.keys(error).sort(), ['Auth', 'Console', 'Error'])
        assert.equal(error.Auth, false)
        assert.equal(error.Error.includes('svc-token'), false)
    }
})

test('Approvals with a status asks each console for that status only', async () =>
{
    const fleet = new FleetFixture(['alpha', 'beta'])
    const runner = await fleet.Runner()

    await runner.Approvals(ApprovalState.Pending)

    assert.deepEqual(fleet.Fake('alpha').ListQueries, ['?status=pending'])
    assert.deepEqual(fleet.Fake('beta').ListQueries, ['?status=pending'])
})

test('Approvals restricted to one console lists only that console, with no status query when none is given', async () =>
{
    const fleet = new FleetFixture(['alpha', 'beta'])
    fleet.Fake('beta').ListBody = { approvals: [FleetFixture.OwnView('ap_9', 'refused', { reason: 'not now' })] }
    const runner = await fleet.Runner()

    const listing = await runner.Approvals(undefined, 'beta')

    assert.deepEqual(listing.Approvals.map(a => a.Console + ':' + a.Approval.Id), ['beta:ap_9'])
    assert.equal(listing.Approvals[0].Approval.Reason, 'not now')
    assert.deepEqual(fleet.Fake('beta').ListQueries, [''])
    assert.equal(fleet.Fake('alpha').Sends.length, 0)
})

test('Approvals on an unknown console throws an ActUsageError before any call', async () =>
{
    const fleet = new FleetFixture(['alpha'])
    const runner = await fleet.Runner()

    await assert.rejects(() => runner.Approvals(undefined, 'ghost'), ActUsageError)
    assert.equal(fleet.TotalSends(), 0)
})

test('Approvals with a status outside the five throws an ActUsageError before any call', async () =>
{
    const fleet = new FleetFixture(['alpha'])
    const runner = await fleet.Runner()

    await assert.rejects(() => runner.Approvals('bogus' as ApprovalState), ActUsageError)
    assert.equal(fleet.TotalSends(), 0)
})

test('Approvals reports a malformed list body as that console error, never a crash', async () =>
{
    const fleet = new FleetFixture(['alpha', 'beta'])
    fleet.Fake('alpha').ListBody = { nope: true }
    fleet.Fake('beta').ListBody = { approvals: [FleetFixture.OwnView('ap_3', 'used')] }
    const runner = await fleet.Runner()

    const listing = await runner.Approvals()

    assert.deepEqual(listing.Approvals.map(a => a.Approval.Id), ['ap_3'])
    assert.deepEqual(listing.Errors.map(e => e.Console), ['alpha'])
})

test('Approvals reports a console whose list carries an unparseable date as that console error; the others still list and project', async () =>
{
    for (const bad of [{ submittedAt: 'garbage' }, { resolvedAt: 'garbage' }, { ticketExpiresAt: 'garbage' }, { expiresAt: undefined }])
    {
        const fleet = new FleetFixture(['alpha', 'beta'])
        fleet.Fake('alpha').ListBody = { approvals: [FleetFixture.OwnView('ap_1', 'pending', bad)] }
        fleet.Fake('beta').ListBody = { approvals: [FleetFixture.OwnView('ap_2', 'pending')] }
        const runner = await fleet.Runner()

        const listing = await runner.Approvals()

        assert.deepEqual(listing.Approvals.map(a => a.Approval.Id), ['ap_2'], JSON.stringify(bad))
        assert.doesNotThrow(() => listing.Approvals.map(a => a.Approval.ToJson()))
        assert.deepEqual(listing.Errors.map(e => e.Console + ':' + e.Error), ['alpha:Error: ApprovalView: malformed approval document'])
    }
})

test('Approvals marks only a rejected bearer as an auth error', async () =>
{
    const fleet = new FleetFixture(['denied', 'old'])
    fleet.Fake('denied').ListStatus = 401
    fleet.Fake('old').ListStatus = 403
    const runner = await fleet.Runner()

    const listing = await runner.Approvals()

    assert.deepEqual(listing.Errors.map(e => e.Console + ':' + String(e.Auth)), ['denied:true', 'old:false'])
})

test('Approvals with no console lists the consoles concurrently, not one after another', async () =>
{
    const fleet = new FleetFixture(['alpha', 'beta'])
    fleet.Fake('alpha').ListHold = fleet.Fake('beta').ListSeen
    fleet.Fake('alpha').ListBody = { approvals: [FleetFixture.OwnView('ap_a', 'pending')] }
    fleet.Fake('beta').ListBody = { approvals: [FleetFixture.OwnView('ap_b', 'pending')] }
    const runner = await fleet.Runner()

    let timer: ReturnType<typeof setTimeout> | undefined
    const sequential = new Promise<'sequential'>(resolve => { timer = setTimeout(() => resolve('sequential'), 2000) })
    const result = await Promise.race([runner.Approvals(), sequential])
    clearTimeout(timer)

    assert.notEqual(result, 'sequential', 'alpha waits on beta: a one-after-another listing never completes')
    assert.deepEqual((result as Awaited<ReturnType<ActRunner['Approvals']>>).Approvals.map(a => a.Console), ['alpha', 'beta'])
})

test('ApprovalStates.Parse accepts the five statuses and refuses anything else with an ActUsageError', () =>
{
    for (const state of ['pending', 'approved', 'refused', 'used', 'expired'])
    {
        assert.equal(ApprovalStates.Parse(state), state)
    }
    assert.throws(() => ApprovalStates.Parse('bogus'), ActUsageError)
    assert.throws(() => ApprovalStates.Parse('PENDING'), ActUsageError)
    assert.throws(() => ApprovalStates.Parse(''), ActUsageError)
})

class TwoConsoleFixture
{
    public readonly Alpha: FakeConsole
    public readonly Beta: FakeConsole

    public constructor(alpha: readonly unknown[], beta: readonly unknown[])
    {
        this.Alpha = new FakeConsole(alpha)
        this.Beta = new FakeConsole(beta)
    }

    public async Runner(): Promise<ActRunner>
    {
        const signer = await LocalEcSigner.Create()
        const kms = new KmsSettings('p', 'l', 'r', 'k', '1', 'C:/x/key.json')
        const profile = (name: string): ConsoleProfile => new ConsoleProfile(name, ConsoleKind.Platform, BaseUrl, Resource, 'https://login.pragmatic-tech.ai/realms/pragmatic-001', 'coordinator', ConsoleUrl)
        const config = new ActConfig(kms, new Map([['alpha', profile('alpha')], ['beta', profile('beta')]]))
        const fakes = new Map<string, FakeConsole>([['alpha', this.Alpha], ['beta', this.Beta]])
        const clientFor = async (p: ConsoleProfile): Promise<AutomationClient> =>
        {
            const fake = fakes.get(p.Name)!
            return new AutomationClient(signer, 'coordinator', 'https://login.test', 'https://login.test/token', new ConsoleClient(BaseUrl, fake), () => new Date(), fake)
        }
        let ms = 0
        const watcherFor = (read: (path: string) => Promise<unknown>): ApprovalWatcher =>
            new ApprovalWatcher(read, async wait => { ms += wait }, () => new Date(ms))
        return new ActRunner(config, clientFor, watcherFor)
    }
}

test('Consoles lists the configured profiles in config order', async () =>
{
    const runner = await new TwoConsoleFixture([], []).Runner()

    assert.deepEqual(runner.Consoles().map(c => c.Name), ['alpha', 'beta'])
})

test('Search with no console lists every console action tagged with its console', async () =>
{
    const runner = await new TwoConsoleFixture([SuspendEntry], [ResumeEntry]).Runner()

    const result = await runner.Search('')

    assert.deepEqual(result.Actions.map(a => a.Console + ':' + a.Action.ActionId), ['alpha:platform.tenants.suspend', 'beta:platform.tenants.resume'])
    assert.equal(result.Errors.length, 0)
})

test('Search keeps the other console actions when one console answers 401, and the error carries no token text', async () =>
{
    const fixture = new TwoConsoleFixture([SuspendEntry], [ResumeEntry])
    fixture.Alpha.CatalogueStatus = 401
    const runner = await fixture.Runner()

    const result = await runner.Search('')

    assert.deepEqual(result.Actions.map(a => a.Console), ['beta'])
    assert.equal(result.Errors.length, 1)
    assert.equal(result.Errors[0].Console, 'alpha')
    assert.ok(result.Errors[0].Error.length > 0)
    assert.equal(result.Errors[0].Error.includes('svc-token'), false)
    assert.equal(result.Errors[0].Error, 'ConsoleAuthError: ConsoleClient: the bearer was rejected with status 401')
})

test('Search with no console fetches the consoles concurrently, not one after another', async () =>
{
    const fixture = new TwoConsoleFixture([SuspendEntry], [ResumeEntry])
    fixture.Alpha.CatalogueHold = fixture.Beta.CatalogueSeen
    const runner = await fixture.Runner()

    let timer: ReturnType<typeof setTimeout> | undefined
    const sequential = new Promise<'sequential'>(resolve => { timer = setTimeout(() => resolve('sequential'), 2000) })
    const result = await Promise.race([runner.Search(''), sequential])
    clearTimeout(timer)

    assert.notEqual(result, 'sequential', 'alpha waits on beta: a one-after-another search never completes')
    assert.deepEqual((result as Awaited<ReturnType<ActRunner['Search']>>).Actions.map(a => a.Console), ['alpha', 'beta'])
})

test('Search restricted to one console reports only that console', async () =>
{
    const runner = await new TwoConsoleFixture([SuspendEntry], [ResumeEntry]).Runner()

    const result = await runner.Search('resume', 'beta')

    assert.deepEqual(result.Actions.map(a => a.Console), ['beta'])
})

test('Search on an unknown console throws an ActUsageError', async () =>
{
    const runner = await new TwoConsoleFixture([SuspendEntry], [ResumeEntry]).Runner()

    await assert.rejects(() => runner.Search('', 'no-such-console'), ActUsageError)
})

test('InvokeValue sends byte-identical canonical bodies for a reordered object, so the redeem digest matches', async () =>
{
    const fixture = new TwoConsoleFixture([SuspendEntry], [])
    let queuedDigest = ''
    fixture.Alpha.OnAction = (_m, _p, body, approval) =>
    {
        const digest = createHash('sha256').update(body ?? new Uint8Array()).digest('hex')
        if (approval === undefined)
        {
            queuedDigest = digest
            return { status: 202, body: { approval: { id: 'ap_1', status: 'pending', action: 'platform.tenants.suspend', expiresAt: '2026-12-13T00:00:00.000Z' } } }
        }
        return digest === queuedDigest ? { status: 200, body: { applied: true } } : { status: 409, body: { error: 'approval_conflict', reason: 'digest' } }
    }
    const runner = await fixture.Runner()
    const params = new Map([['id', 't1']])

    const queued = await runner.InvokeValue('alpha', 'platform.tenants.suspend', params, { reason: 'cleanup', force: true }, { Wait: false })
    const redeemed = await runner.InvokeValue('alpha', 'platform.tenants.suspend', params, { force: true, reason: 'cleanup' }, { Wait: false, ApprovalId: 'ap_1' })

    assert.equal(queued.Kind, OutcomeKind.Queued)
    assert.equal(redeemed.Kind, OutcomeKind.Executed)
})

test('InvokeValue refuses a local None action without any action call', async () =>
{
    const fixture = new TwoConsoleFixture([DeleteEntry], [])
    const runner = await fixture.Runner()

    const outcome = await runner.InvokeValue('alpha', 'platform.tenants.delete', new Map([['id', 't1']]), undefined, { Wait: false })

    assert.equal(outcome.Local, true)
    assert.equal(fixture.Alpha.ActionSends().length, 0)
})
