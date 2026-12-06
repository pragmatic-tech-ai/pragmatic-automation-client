import { test } from 'node:test'
import assert from 'node:assert/strict'
import { HttpResponse } from '../../http/http-response.js'
import type { IHttpTransport } from '../../http/http-transport.js'
import { LocalEcSigner } from '../../crypto/local-ec-signer.js'
import { ConsoleClient } from '../../console/console-client.js'
import { AutomationClient } from '../../automation-client.js'
import { ActConfig, ConsoleKind, ConsoleProfile } from '../act-config.js'
import { KmsSettings } from '../../credential/kms-settings.js'
import { ApprovalWatcher } from '../approval-watcher.js'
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
    public Approval: unknown = undefined
    public OnAction: (method: string, path: string, body: Uint8Array | undefined, approval: string | undefined) => Reply = () => ({ status: 500, body: {} })

    public constructor(private readonly catalogue: readonly unknown[])
    {
    }

    public async PostForm(): Promise<HttpResponse>
    {
        return new HttpResponse(200, { access_token: 'svc-token', token_type: 'Bearer', expires_in: 300 })
    }

    public async Send(method: string, url: string, body: Uint8Array | undefined, _bearer: string, headers?: ReadonlyMap<string, string>): Promise<HttpResponse>
    {
        const path = new URL(url).pathname
        const approval = headers?.get('Pragmatic-Approval')
        this.Sends.push({ Method: method, Path: path, Body: body, Approval: approval })
        if (method === 'GET' && path === ActionsPath)
        {
            return new HttpResponse(200, { actions: this.catalogue })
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
