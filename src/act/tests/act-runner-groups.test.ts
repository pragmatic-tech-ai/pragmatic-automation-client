import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AutomationClient } from '../../automation-client.js'
import { HttpResponse } from '../../http/http-response.js'
import { ActConfig, ConsoleKind, ConsoleProfile } from '../act-config.js'
import { KmsSettings } from '../../credential/kms-settings.js'
import { ApprovalWatcher } from '../approval-watcher.js'
import { ActRunner } from '../act-runner.js'
import { GroupOutcomeKind } from '../group-outcome.js'
import type { GroupItemInput } from '../group-request.js'

const Catalogue = {
    actions: [
        { action: 'platform.tenant.delete', method: 'DELETE', pattern: '/api/tenants/:id', ceiling: 'supervised', level: 'supervised' },
        { action: 'platform.tenant.wipe', method: 'DELETE', pattern: '/api/tenants/:id/wipe', ceiling: 'none', level: 'none' },
    ],
}

interface Call
{
    Method: string
    Path: string
    Body: string | undefined
}

/** A structural stand-in for AutomationClient: the catalogue read, group reads and raw group calls, recording calls. */
class FakeClient
{
    public readonly Calls: Call[] = []

    public constructor(
        private readonly responses: ReadonlyMap<string, HttpResponse>,
        private readonly gets: ReadonlyMap<string, unknown> = new Map())
    {
    }

    public Get(_resource: string, path: string): Promise<unknown>
    {
        if (path.endsWith('/actions'))
        {
            return Promise.resolve(Catalogue)
        }
        const body = this.gets.get(path)
        if (body === undefined)
        {
            return Promise.reject(new Error('no GET stub for ' + path))
        }
        return Promise.resolve(body)
    }

    public Call(_resource: string, method: string, path: string, body?: Uint8Array): Promise<HttpResponse>
    {
        this.Calls.push({ Method: method, Path: path, Body: body === undefined ? undefined : Buffer.from(body).toString('utf8') })
        const response = this.responses.get(path)
        return response === undefined ? Promise.reject(new Error('no call stub for ' + path)) : Promise.resolve(response)
    }
}

function runnerWith(client: FakeClient): ActRunner
{
    const profile = new ConsoleProfile('platform', ConsoleKind.Platform, 'https://admin.test', 'pragmatic-platform-admin', 'https://login.test', 'coordinator', 'https://admin.test')
    const config = new ActConfig(new KmsSettings('p', 'l', 'r', 'k', '1', '/x/key.json'), new Map([['platform', profile]]))
    const watcherFor = (read: (path: string) => Promise<unknown>): ApprovalWatcher => new ApprovalWatcher(read, async () => undefined, () => new Date())
    return new ActRunner(config, async () => client as unknown as AutomationClient, watcherFor)
}

const twoDeletes: GroupItemInput[] = [
    { Action: 'platform.tenant.delete', Params: new Map([['id', 'acme']]), Body: undefined },
    { Action: 'platform.tenant.delete', Params: new Map([['id', 'globex']]), Body: undefined },
]

test('QueueGroup freezes the ordered items and relays the queued group with its approval link', async () =>
{
    const client = new FakeClient(new Map([[
        '/api/automation/groups',
        new HttpResponse(202, { group: { id: 'g1', status: 'pending', count: 2, expiresAt: '2026-12-20T00:00:00.000Z', link: 'https://admin.test/approvals/g1' } }),
    ]]))
    const outcome = await runnerWith(client).QueueGroup('platform', twoDeletes)
    assert.equal(outcome.Kind, GroupOutcomeKind.Queued)
    assert.equal(outcome.Summary?.Id, 'g1')
    assert.equal(outcome.ApproveAt(), 'https://admin.test/approvals/g1')
    // One POST, carrying the ordered, path-filled items.
    assert.equal(client.Calls.length, 1)
    const sent = JSON.parse(client.Calls[0].Body ?? '')
    assert.deepEqual(sent.items, [
        { method: 'DELETE', path: '/api/tenants/acme' },
        { method: 'DELETE', path: '/api/tenants/globex' },
    ])
})

test('QueueGroup refuses locally when any item is a None-level action, making no call', async () =>
{
    const client = new FakeClient(new Map())
    const items: GroupItemInput[] = [
        { Action: 'platform.tenant.delete', Params: new Map([['id', 'acme']]), Body: undefined },
        { Action: 'platform.tenant.wipe', Params: new Map([['id', 'acme']]), Body: undefined },
    ]
    const outcome = await runnerWith(client).QueueGroup('platform', items)
    assert.equal(outcome.Kind, GroupOutcomeKind.Refused)
    assert.equal(outcome.Index, 1)
    assert.equal(outcome.Action, 'platform.tenant.wipe')
    assert.equal(client.Calls.length, 0)
})

test('QueueGroup relays a server freeze refusal (422)', async () =>
{
    const client = new FakeClient(new Map([[
        '/api/automation/groups',
        new HttpResponse(422, { error: 'group_refused', reason: 'ceiling', index: 0, action: 'platform.tenant.delete', ceiling: 'supervised' }),
    ]]))
    const outcome = await runnerWith(client).QueueGroup('platform', twoDeletes)
    assert.equal(outcome.Kind, GroupOutcomeKind.Refused)
    assert.equal(outcome.Reason, 'ceiling')
    assert.equal(outcome.Index, 0)
})

test('RedeemGroup relays the execution report on 200', async () =>
{
    const report = { groupId: 'g1', executed: 2, failed: 0, skipped: 0, items: [] }
    const client = new FakeClient(new Map([['/api/automation/groups/g1/redeem', new HttpResponse(200, { report })]]))
    const outcome = await runnerWith(client).RedeemGroup('platform', 'g1')
    assert.equal(outcome.Kind, GroupOutcomeKind.Executed)
    assert.deepEqual(outcome.Report, report)
    assert.equal(client.Calls[0].Method, 'POST')
    assert.equal(client.Calls[0].Path, '/api/automation/groups/g1/redeem')
})

test('RedeemGroup relays a conflict on 409 (e.g. a re-redeem)', async () =>
{
    const client = new FakeClient(new Map([['/api/automation/groups/g1/redeem', new HttpResponse(409, { error: 'group_conflict', reason: 'used' })]]))
    const outcome = await runnerWith(client).RedeemGroup('platform', 'g1')
    assert.equal(outcome.Kind, GroupOutcomeKind.Conflict)
    assert.equal(outcome.Reason, 'used')
})

test('GroupStatus reads one group back as a status outcome', async () =>
{
    const client = new FakeClient(new Map(), new Map([['/api/automation/groups/g1', { id: 'g1', status: 'approved', count: 3 }]]))
    const outcome = await runnerWith(client).GroupStatus('platform', 'g1')
    assert.equal(outcome.Kind, GroupOutcomeKind.Status)
    assert.equal(outcome.Summary?.Status, 'approved')
    assert.equal(outcome.Summary?.Count, 3)
})

test('Read fetches a resource list verbatim (tenant enumeration)', async () =>
{
    const tenants = [{ id: 'acme', displayName: 'Acme' }]
    const client = new FakeClient(new Map(), new Map([['/api/tenants', tenants]]))
    const body = await runnerWith(client).Read('platform', '/api/tenants')
    assert.deepEqual(body, tenants)
})
