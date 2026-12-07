import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ApprovalWatcher, ApprovalView, ApprovalState } from '../approval-watcher.js'
import { ConsoleCallError } from '../../console/console-client.js'

const Id = 'ap_abc/1'

function PendingBody(): unknown
{
    return { id: Id, status: 'pending', action: 'platform.tenants.suspend', method: 'POST', path: '/api/tenants/t1/suspend', preview: '{"name":"[sensitive]"}', submittedAt: '2026-12-06T00:00:00.000Z', expiresAt: '2026-12-13T00:00:00.000Z' }
}

/** A fake console read that replays a scripted sequence of bodies (or errors), and a virtual clock sleep advances. */
class Fake
{
    public ms = 0
    public reads = 0
    public readonly Paths: string[] = []

    public constructor(private readonly script: ReadonlyArray<unknown | Error>)
    {
    }

    public Read = async (path: string): Promise<unknown> =>
    {
        this.Paths.push(path)
        const step = this.script[Math.min(this.reads, this.script.length - 1)]
        this.reads++
        if (step instanceof Error)
        {
            throw step
        }
        return step
    }

    public Sleep = async (ms: number): Promise<void> =>
    {
        this.ms += ms
    }

    public Now = (): Date => new Date(this.ms)
}

test('polls until approved and returns the approved view after three reads', async () =>
{
    const fake = new Fake([PendingBody(), PendingBody(), { ...PendingBody() as object, status: 'approved', ticketExpiresAt: '2026-12-07T00:00:00.000Z' }])
    const watcher = new ApprovalWatcher(fake.Read, fake.Sleep, fake.Now)

    const view = await watcher.Await(Id, 900000, 5000)

    assert.equal(view.State, ApprovalState.Approved)
    assert.equal(fake.reads, 3)
    assert.equal(fake.Paths[0], '/api/automation/approvals/' + encodeURIComponent(Id))
})

test('a refused view carries resolvedBy and reason', async () =>
{
    const fake = new Fake([{ ...PendingBody() as object, status: 'refused', resolvedBy: 'owner@pragmatic-tech.ai', reason: 'not now', resolvedAt: '2026-12-06T01:00:00.000Z' }])
    const watcher = new ApprovalWatcher(fake.Read, fake.Sleep, fake.Now)

    const view = await watcher.Await(Id, 900000, 5000)

    assert.equal(view.State, ApprovalState.Refused)
    assert.equal(view.ResolvedBy, 'owner@pragmatic-tech.ai')
    assert.equal(view.Reason, 'not now')
})

test('a perpetual pending times out after ceil(timeout/poll) reads, returning the last pending view', async () =>
{
    const fake = new Fake([PendingBody()])
    const watcher = new ApprovalWatcher(fake.Read, fake.Sleep, fake.Now)

    const view = await watcher.Await(Id, 12, 5)

    assert.equal(view.State, ApprovalState.Pending)
    assert.equal(fake.reads, 3)
})

test('a 404 (ConsoleCallError) propagates out of Await', async () =>
{
    const fake = new Fake([new ConsoleCallError(404, { error: 'not_found' })])
    const watcher = new ApprovalWatcher(fake.Read, fake.Sleep, fake.Now)

    await assert.rejects(() => watcher.Await(Id, 900000, 5000), ConsoleCallError)
})

test('an unknown status is refused', async () =>
{
    const fake = new Fake([{ ...PendingBody() as object, status: 'weird' }])
    const watcher = new ApprovalWatcher(fake.Read, fake.Sleep, fake.Now)

    await assert.rejects(() => watcher.Await(Id, 900000, 5000))
})

test('ApprovalView.FromBody keeps the lean subset and drops preview', () =>
{
    const view = ApprovalView.FromBody(PendingBody())

    assert.equal(view.Id, Id)
    assert.equal(view.State, ApprovalState.Pending)
    assert.equal(view.ActionId, 'platform.tenants.suspend')
    assert.equal(view.ExpiresAt.toISOString(), '2026-12-13T00:00:00.000Z')
    assert.equal((view as unknown as Record<string, unknown>).Preview, undefined)
    assert.equal((view as unknown as Record<string, unknown>).preview, undefined)
})

test('ApprovalView carries the console link through FromBody and ToJson, never the preview', () =>
{
    const link = 'https://admin.pragmatic-tech.ai/approvals/' + Id
    const view = ApprovalView.FromBody({ ...PendingBody() as object, preview: 'SECRET-PREVIEW', link })

    assert.equal(view.Link, link)
    const json = view.ToJson()
    assert.equal(json.link, link)
    assert.equal('preview' in json, false)
    assert.equal(JSON.stringify(json).includes('SECRET-PREVIEW'), false)
    assert.equal('link' in ApprovalView.FromBody(PendingBody()).ToJson(), false, 'no link key when the console sent none')
})
