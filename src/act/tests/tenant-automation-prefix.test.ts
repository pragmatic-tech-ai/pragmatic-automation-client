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
import { OutcomeKind } from '../act-outcome.js'

/**
 * A tenant console as pragmatic-tenant-admin mounts it: its automation surface lives under `/tenant-api/automation`
 * (not the platform/ledger `/api/automation`), and anything else under `/api/automation` is the console's SPA fallback
 * (HTML, not a JSON document). Records every path it is sent.
 */
class TenantConsoleFake implements IHttpTransport
{
    public static readonly Prefix = '/tenant-api/automation'
    public static readonly CreateEntry = { action: 'tenant.environment.create', method: 'POST', pattern: '/tenant-api/environments', ceiling: 'supervised', level: 'supervised' }
    public static readonly ApprovalId = 'ap_t1'
    public readonly Paths: string[] = []
    public ApprovalStatus = 'pending'

    public async PostForm(): Promise<HttpResponse>
    {
        return new HttpResponse(200, { access_token: 'svc-token', token_type: 'Bearer', expires_in: 300 })
    }

    public async Send(method: string, url: string, _body: Uint8Array | undefined, _bearer: string, headers?: ReadonlyMap<string, string>): Promise<HttpResponse>
    {
        const F = TenantConsoleFake
        const path = new URL(url).pathname
        this.Paths.push(method + ' ' + path)
        if (method === 'GET' && path === F.Prefix + '/actions')
        {
            return new HttpResponse(200, { actions: [F.CreateEntry] })
        }
        if (method === 'GET' && path === F.Prefix + '/approvals')
        {
            return new HttpResponse(200, { approvals: [F.View(this.ApprovalStatus)] })
        }
        if (method === 'GET' && path === F.Prefix + '/approvals/' + F.ApprovalId)
        {
            return new HttpResponse(200, F.View(this.ApprovalStatus))
        }
        if (method === 'POST' && path === '/tenant-api/environments')
        {
            if (headers?.get('Pragmatic-Approval') === F.ApprovalId)
            {
                return new HttpResponse(201, { name: 'pragmatic-dev' })
            }
            this.ApprovalStatus = 'approved'
            return new HttpResponse(202, { approval: { id: F.ApprovalId, status: 'pending', action: F.CreateEntry.action, expiresAt: '2026-12-15T00:00:00.000Z' } })
        }
        return new HttpResponse(200, '<!doctype html>')
    }

    private static View(status: string): unknown
    {
        return { id: TenantConsoleFake.ApprovalId, status, action: TenantConsoleFake.CreateEntry.action, method: 'POST', path: '/tenant-api/environments', submittedAt: '2026-12-08T00:00:00.000Z', expiresAt: '2026-12-15T00:00:00.000Z' }
    }

    public static async Runner(fake: TenantConsoleFake): Promise<ActRunner>
    {
        const baseUrl = 'http://tenant.test'
        const profile = new ConsoleProfile('tenant', ConsoleKind.Tenant, baseUrl, 'pragmatic-tenant-admin', 'https://login.test/realms/r', 'coordinator', 'https://tenant.test')
        const config = new ActConfig(new KmsSettings('p', 'l', 'r', 'k', '1', 'C:/x/key.json'), new Map([['tenant', profile]]))
        const client = new AutomationClient(await LocalEcSigner.Create(), 'coordinator', 'https://login.test', 'https://login.test/token', new ConsoleClient(baseUrl, fake), () => new Date(), fake)
        let ms = 0
        const watcherFor = (read: (path: string) => Promise<unknown>): ApprovalWatcher => new ApprovalWatcher(read, async wait => { ms += wait }, () => new Date(ms))
        return new ActRunner(config, async () => client, watcherFor)
    }
}

test('the automation prefix is /tenant-api/automation for a tenant console and /api/automation otherwise', () =>
{
    const profile = (kind: ConsoleKind): ConsoleProfile => new ConsoleProfile('c', kind, 'https://x.test', 'r', 'https://i.test', 'coordinator', 'https://x.test')

    assert.equal(profile(ConsoleKind.Tenant).AutomationPrefix, '/tenant-api/automation')
    assert.equal(profile(ConsoleKind.Platform).AutomationPrefix, '/api/automation')
    assert.equal(profile(ConsoleKind.Ledger).AutomationPrefix, '/api/automation')
})

test('a tenant console catalogue is read from /tenant-api/automation/actions', async () =>
{
    const fake = new TenantConsoleFake()
    const runner = await TenantConsoleFake.Runner(fake)

    const found = await runner.Search('environment', 'tenant')

    assert.deepEqual(found.Errors, [])
    assert.deepEqual(found.Actions.map(a => a.Action.ActionId), ['tenant.environment.create'])
    assert.ok(fake.Paths.includes('GET /tenant-api/automation/actions'))
})

test('tenant approvals are listed and read under /tenant-api/automation/approvals', async () =>
{
    const fake = new TenantConsoleFake()
    const runner = await TenantConsoleFake.Runner(fake)

    const listing = await runner.Approvals(undefined, 'tenant')
    const one = await runner.Approval('tenant', TenantConsoleFake.ApprovalId)

    assert.deepEqual(listing.Errors, [])
    assert.equal(listing.Approvals.length, 1)
    assert.equal(one.Id, TenantConsoleFake.ApprovalId)
    assert.ok(fake.Paths.includes('GET /tenant-api/automation/approvals'))
    assert.ok(fake.Paths.includes('GET /tenant-api/automation/approvals/' + TenantConsoleFake.ApprovalId))
})

test('a waited tenant invoke polls its approval under /tenant-api/automation and redeems it', async () =>
{
    const fake = new TenantConsoleFake()
    const runner = await TenantConsoleFake.Runner(fake)

    const outcome = await runner.InvokeValue('tenant', 'tenant.environment.create', new Map(), { name: 'pragmatic-dev' }, { Wait: true, PollMs: 10, TimeoutMs: 100 })

    assert.equal(outcome.Kind, OutcomeKind.Executed)
    assert.ok(fake.Paths.includes('GET /tenant-api/automation/approvals/' + TenantConsoleFake.ApprovalId))
    assert.ok(!fake.Paths.some(p => p.includes(' /api/automation')))
})
