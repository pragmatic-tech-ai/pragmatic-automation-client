import { test } from 'node:test'
import assert from 'node:assert/strict'
import { HttpResponse } from '../../http/http-response.js'
import type { IHttpTransport } from '../../http/http-transport.js'
import { LocalEcSigner } from '../../crypto/local-ec-signer.js'
import { ConsoleClient } from '../../console/console-client.js'
import { AutomationClient } from '../../automation-client.js'
import { ActConfig, ConsoleKind, ConsoleProfile } from '../../act/act-config.js'
import { KmsSettings } from '../../credential/kms-settings.js'
import { ApprovalWatcher } from '../../act/approval-watcher.js'
import { ActRunner } from '../../act/act-runner.js'
import { ActCli } from '../act-cli.js'
import { ExitCode } from '../exit-code.js'

const Resource = 'pragmatic-platform-admin'
const BaseUrl = 'http://console.test'
const ConsoleUrl = 'https://admin.pragmatic-tech.ai'
const ActionsPath = '/api/automation/actions'
const SentinelToken = 'SENTINEL-TOKEN-7f3a'
const SentinelBody = '{"code":"SENTINEL-BODY-91c2"}'

interface Reply { status: number, body: unknown }

const Catalogue: readonly unknown[] = [
    { action: 'platform.tenants.resume', method: 'POST', pattern: '/api/tenants/:id/resume', ceiling: 'autonomous', level: 'autonomous' },
    { action: 'platform.tenants.suspend', method: 'POST', pattern: '/api/tenants/:id/suspend', ceiling: 'supervised', level: 'supervised' },
    { action: 'platform.tenants.delete', method: 'POST', pattern: '/api/tenants/:id/delete', ceiling: 'none', level: 'none' },
    { action: 'platform.ops.link', method: 'POST', pattern: '/api/a/:x/b/:y', ceiling: 'autonomous', level: 'autonomous' },
]

class FakeConsole implements IHttpTransport
{
    public readonly Sends: Array<{ Method: string, Path: string, Body: Uint8Array | undefined, Approval: string | undefined }> = []
    public Approval: unknown = undefined
    public ListStatus = 200
    public ListBody: unknown = { approvals: [] }
    public readonly ListQueries: string[] = []
    public OnAction: (method: string, path: string, body: Uint8Array | undefined, approval: string | undefined) => Reply = () => ({ status: 200, body: { applied: true } })

    public async PostForm(): Promise<HttpResponse>
    {
        return new HttpResponse(200, { access_token: SentinelToken, token_type: 'Bearer', expires_in: 300 })
    }

    public async Send(method: string, url: string, body: Uint8Array | undefined, _bearer: string, headers?: ReadonlyMap<string, string>): Promise<HttpResponse>
    {
        const parsed = new URL(url)
        const path = parsed.pathname
        const approval = headers?.get('Pragmatic-Approval') ?? undefined
        this.Sends.push({ Method: method, Path: path, Body: body, Approval: approval })
        if (method === 'GET' && path === '/api/automation/approvals')
        {
            this.ListQueries.push(parsed.search)
            return new HttpResponse(this.ListStatus, this.ListBody)
        }
        if (method === 'GET' && path === ActionsPath)
        {
            return new HttpResponse(200, { actions: Catalogue })
        }
        if (method === 'GET' && path.startsWith('/api/automation/approvals/'))
        {
            return this.Approval === undefined ? new HttpResponse(404, { error: 'not_found' }) : new HttpResponse(200, this.Approval)
        }
        const reply = this.OnAction(method, path, body, approval)
        return new HttpResponse(reply.status, reply.body)
    }
}

/** The own-approvals entries the CLI fakes serve, as the console serialises them (with a preview the client must drop). */
class OwnList
{
    public static readonly Link = 'https://admin.pragmatic-tech.ai/approvals/ap_1'

    public static Body(preview: string): unknown
    {
        return { approvals: [
            { id: 'ap_1', status: 'approved', action: 'platform.tenants.suspend', method: 'POST', path: '/api/tenants/t1/suspend', preview, submittedAt: '2026-12-06T00:00:00.000Z', expiresAt: '2026-12-13T00:00:00.000Z', resolvedBy: 'owner@pragmatic-tech.ai', resolvedAt: '2026-12-06T02:00:00.000Z', ticketExpiresAt: '2026-12-07T00:00:00.000Z', link: OwnList.Link },
            { id: 'ap_2', status: 'pending', action: 'platform.tenants.suspend', method: 'POST', path: '/api/tenants/t2/suspend', preview, submittedAt: '2026-12-06T01:00:00.000Z', expiresAt: '2026-12-13T00:00:00.000Z' },
        ] }
    }
}

class Io
{
    public Out = ''
    public Err = ''
    public Stdin: Uint8Array = Buffer.alloc(0)
    public readonly Files = new Map<string, Uint8Array>()

    public Stdout = (text: string): void => { this.Out += text }
    public Stderr = (text: string): void => { this.Err += text }
    public ReadStdin = async (): Promise<Uint8Array> => this.Stdin
    public ReadFile = async (path: string): Promise<Uint8Array> =>
    {
        const file = this.Files.get(path)
        if (file === undefined)
        {
            throw new Error('no such file')
        }
        return file
    }
}

async function BuildCli(fake: FakeConsole): Promise<{ cli: ActCli, io: Io }>
{
    const signer = await LocalEcSigner.Create()
    const kms = new KmsSettings('p', 'l', 'r', 'k', '1', 'C:/x/key.json')
    const profile = new ConsoleProfile('platform', ConsoleKind.Platform, BaseUrl, Resource, 'https://login.test', 'coordinator', ConsoleUrl)
    const config = new ActConfig(kms, new Map([['platform', profile]]))
    const client = new AutomationClient(signer, 'coordinator', 'https://login.test', 'https://login.test/token', new ConsoleClient(BaseUrl, fake), () => new Date(), fake)
    let ms = 0
    const watcherFor = (read: (path: string) => Promise<unknown>): ApprovalWatcher =>
        new ApprovalWatcher(read, async wait => { ms += wait }, () => new Date(ms))
    const runner = new ActRunner(config, async () => client, watcherFor)
    const io = new Io()
    const cli = new ActCli(async () => runner, io, {}, 'C:/home')
    return { cli, io }
}

test('an executed action exits 0', async () =>
{
    const fake = new FakeConsole()
    const { cli } = await BuildCli(fake)

    const code = await cli.Run(['platform', 'tenants', 'resume', '--param', 'id=t1'])

    assert.equal(code, ExitCode.Executed)
})

test('a local None refusal exits 2', async () =>
{
    const fake = new FakeConsole()
    const { cli, io } = await BuildCli(fake)

    const code = await cli.Run(['platform', 'tenants', 'delete', '--param', 'id=t1'])

    assert.equal(code, ExitCode.Refused)
    assert.equal(JSON.parse(io.Out).kind, 'refused')
})

test('a queued action exits 3 and prints next with --approval', async () =>
{
    const fake = new FakeConsole()
    fake.OnAction = () => ({ status: 202, body: { approval: { id: 'ap_42', status: 'pending', action: 'platform.tenants.suspend', expiresAt: '2026-12-13T00:00:00.000Z' } } })
    const { cli, io } = await BuildCli(fake)

    const code = await cli.Run(['platform', 'tenants', 'suspend', '--param', 'id=t1'])

    assert.equal(code, ExitCode.Queued)
    const out = JSON.parse(io.Out)
    assert.equal(out.kind, 'queued')
    assert.match(out.next, /--approval ap_42/)
    assert.match(out.next, /platform tenants suspend/)
})

test('a queued action with a console link prints it as approve, keeping next the exact re-run command', async () =>
{
    const link = 'https://admin.pragmatic-tech.ai/approvals/ap_42'
    const fake = new FakeConsole()
    fake.OnAction = () => ({ status: 202, body: { approval: { id: 'ap_42', status: 'pending', action: 'platform.tenants.suspend', expiresAt: '2026-12-13T00:00:00.000Z', link } } })
    const { cli, io } = await BuildCli(fake)

    const code = await cli.Run(['platform', 'tenants', 'suspend', '--param', 'id=t1'])

    assert.equal(code, ExitCode.Queued)
    const out = JSON.parse(io.Out)
    assert.equal(out.approval.link, link)
    assert.equal(out.approve, link)
    assert.equal(out.next, 'pragmatic-act platform tenants suspend --param id=t1 --approval ap_42')
})

test('a queued action from an older console (no link) points approve at the console URL plus the id, never undefined', async () =>
{
    const fake = new FakeConsole()
    fake.OnAction = () => ({ status: 202, body: { approval: { id: 'ap_42', status: 'pending', action: 'platform.tenants.suspend', expiresAt: '2026-12-13T00:00:00.000Z' } } })
    const { cli, io } = await BuildCli(fake)

    const code = await cli.Run(['platform', 'tenants', 'suspend', '--param', 'id=t1'])

    assert.equal(code, ExitCode.Queued)
    const out = JSON.parse(io.Out)
    assert.ok(out.approve.includes(ConsoleUrl) && out.approve.includes('ap_42'), out.approve)
    assert.equal(io.Out.includes('undefined'), false)
    assert.equal(io.Err.includes('undefined'), false)
})

test('an approval refused by the human exits 4', async () =>
{
    const fake = new FakeConsole()
    fake.OnAction = () => ({ status: 202, body: { approval: { id: 'ap_1', status: 'pending', action: 'platform.tenants.suspend', expiresAt: '2026-12-13T00:00:00.000Z' } } })
    fake.Approval = { id: 'ap_1', status: 'refused', action: 'platform.tenants.suspend', method: 'POST', path: '/x', preview: '{}', submittedAt: '2026-12-06T00:00:00.000Z', expiresAt: '2026-12-13T00:00:00.000Z', resolvedBy: 'owner', reason: 'no' }
    const { cli } = await BuildCli(fake)

    const code = await cli.Run(['platform', 'tenants', 'suspend', '--param', 'id=t1', '--wait', '--timeout', '900'])

    assert.equal(code, ExitCode.ApprovalRefused)
})

test('an expired approval exits 5', async () =>
{
    const fake = new FakeConsole()
    fake.OnAction = () => ({ status: 202, body: { approval: { id: 'ap_1', status: 'pending', action: 'platform.tenants.suspend', expiresAt: '2026-12-13T00:00:00.000Z' } } })
    fake.Approval = { id: 'ap_1', status: 'expired', action: 'platform.tenants.suspend', method: 'POST', path: '/x', preview: '{}', submittedAt: '2026-12-06T00:00:00.000Z', expiresAt: '2026-12-13T00:00:00.000Z' }
    const { cli } = await BuildCli(fake)

    const code = await cli.Run(['platform', 'tenants', 'suspend', '--param', 'id=t1', '--wait'])

    assert.equal(code, ExitCode.ApprovalExpired)
})

test('a conflict exits 6', async () =>
{
    const fake = new FakeConsole()
    fake.OnAction = () => ({ status: 409, body: { error: 'approval_conflict', reason: 'used' } })
    const { cli, io } = await BuildCli(fake)
    io.Files.set('b.json', Buffer.from('{"reason":"x"}'))

    const code = await cli.Run(['platform', 'tenants', 'suspend', '--param', 'id=t1', '--approval', 'ap_old', '--body-file', 'b.json'])

    assert.equal(code, ExitCode.Conflict)
})

test('--param is repeatable and fills multiple path segments', async () =>
{
    const fake = new FakeConsole()
    const { cli } = await BuildCli(fake)

    await cli.Run(['platform', 'ops', 'link', '--param', 'x=1', '--param', 'y=2'])

    const actionSend = fake.Sends.find(s => s.Path.startsWith('/api/a/'))
    assert.equal(actionSend?.Path, '/api/a/1/b/2')
})

test('a --param without = exits 64', async () =>
{
    const fake = new FakeConsole()
    const { cli } = await BuildCli(fake)

    const code = await cli.Run(['platform', 'tenants', 'resume', '--param', 'idt1'])

    assert.equal(code, ExitCode.Usage)
})

test('an unknown flag exits 64', async () =>
{
    const fake = new FakeConsole()
    const { cli } = await BuildCli(fake)

    const code = await cli.Run(['platform', 'tenants', 'resume', '--nonsense'])

    assert.equal(code, ExitCode.Usage)
})

test('the deliberately-absent --body flag exits 64', async () =>
{
    const fake = new FakeConsole()
    const { cli } = await BuildCli(fake)

    const code = await cli.Run(['platform', 'tenants', 'resume', '--body', '{"x":1}'])

    assert.equal(code, ExitCode.Usage)
})

test('--body-file - reads the body from stdin, frozen to bytes', async () =>
{
    const fake = new FakeConsole()
    let seen: Uint8Array | undefined
    fake.OnAction = (_m, _p, body) => { seen = body; return { status: 200, body: { applied: true } } }
    const { cli, io } = await BuildCli(fake)
    io.Stdin = Buffer.from('{ "reason": "x" }')

    const code = await cli.Run(['platform', 'tenants', 'resume', '--param', 'id=t1', '--body-file', '-'])

    assert.equal(code, ExitCode.Executed)
    assert.equal(Buffer.from(seen!).toString('utf8'), '{"reason":"x"}')
})

test('--approval without --wait still executes the single redeem', async () =>
{
    const fake = new FakeConsole()
    fake.OnAction = (_m, _p, _b, approval) => approval === 'ap_ok' ? ({ status: 200, body: { applied: true } }) : ({ status: 202, body: {} })
    const { cli, io } = await BuildCli(fake)
    io.Files.set('b.json', Buffer.from('{"reason":"x"}'))

    const code = await cli.Run(['platform', 'tenants', 'suspend', '--param', 'id=t1', '--approval', 'ap_ok', '--body-file', 'b.json'])

    assert.equal(code, ExitCode.Executed)
    const actionSends = fake.Sends.filter(s => s.Path.includes('/suspend'))
    assert.equal(actionSends.length, 1)
    assert.equal(actionSends[0].Approval, 'ap_ok')
})

test('the actions subcommand prints the catalogue', async () =>
{
    const fake = new FakeConsole()
    const { cli, io } = await BuildCli(fake)

    const code = await cli.Run(['platform', 'actions', 'tenants'])

    assert.equal(code, ExitCode.Executed)
    const out = JSON.parse(io.Out)
    assert.equal(out.console, 'platform')
    assert.equal(out.actions.length, 3)
    assert.equal(out.actions[0].action, 'platform.tenants.resume')
})

test('the approval subcommand prints the view without preview', async () =>
{
    const fake = new FakeConsole()
    fake.Approval = { id: 'ap_1', status: 'pending', action: 'platform.tenants.suspend', method: 'POST', path: '/x', preview: 'SECRET-PREVIEW', submittedAt: '2026-12-06T00:00:00.000Z', expiresAt: '2026-12-13T00:00:00.000Z' }
    const { cli, io } = await BuildCli(fake)

    const code = await cli.Run(['platform', 'approval', 'ap_1'])

    assert.equal(code, ExitCode.Executed)
    assert.equal(JSON.parse(io.Out).id, 'ap_1')
    assert.equal(io.Out.includes('SECRET-PREVIEW'), false)
})

test('the approvals subcommand lists the console own approvals with their links, never the preview', async () =>
{
    const fake = new FakeConsole()
    fake.ListBody = OwnList.Body('SECRET-PREVIEW')
    const { cli, io } = await BuildCli(fake)

    const code = await cli.Run(['platform', 'approvals'])

    assert.equal(code, ExitCode.Executed)
    const out = JSON.parse(io.Out)
    assert.equal(out.console, 'platform')
    assert.deepEqual(out.errors, [])
    assert.deepEqual(out.approvals.map((a: { console: string, id: string, status: string }) => a.console + ':' + a.id + ':' + a.status), ['platform:ap_1:approved', 'platform:ap_2:pending'])
    assert.equal(out.approvals[0].link, OwnList.Link)
    assert.equal(out.approvals[0].resolvedAt, '2026-12-06T02:00:00.000Z')
    assert.equal('link' in out.approvals[1], false)
    assert.equal(io.Out.includes('SECRET-PREVIEW'), false)
    assert.equal(io.Out.includes('"preview"'), false)
    assert.deepEqual(fake.ListQueries, [''])
})

test('approvals with no console lists every console', async () =>
{
    const fake = new FakeConsole()
    fake.ListBody = OwnList.Body('{}')
    const { cli, io } = await BuildCli(fake)

    const code = await cli.Run(['approvals'])

    assert.equal(code, ExitCode.Executed)
    const out = JSON.parse(io.Out)
    assert.equal('console' in out, false)
    assert.equal(out.approvals.length, 2)
    assert.deepEqual(out.errors, [])
})

test('approvals --status passes the status filter to the console', async () =>
{
    const fake = new FakeConsole()
    const { cli } = await BuildCli(fake)

    const code = await cli.Run(['platform', 'approvals', '--status', 'pending'])

    assert.equal(code, ExitCode.Executed)
    assert.deepEqual(fake.ListQueries, ['?status=pending'])
})

test('approvals --status outside the five exits 64 before any console call', async () =>
{
    for (const argv of [['platform', 'approvals', '--status', 'bogus'], ['approvals', '--status', 'Pending']])
    {
        const fake = new FakeConsole()
        const { cli, io } = await BuildCli(fake)

        const code = await cli.Run(argv)

        assert.equal(code, ExitCode.Usage, argv.join(' '))
        assert.equal(fake.Sends.length, 0)
        assert.match(io.Err, /status/)
    }
})

test('--status on a command other than approvals, or extra approvals arguments, exits 64', async () =>
{
    for (const argv of [['platform', 'tenants', 'resume', '--param', 'id=t1', '--status', 'pending'], ['platform', 'approvals', 'extra'], ['approvals', 'extra', 'more']])
    {
        const fake = new FakeConsole()
        const { cli } = await BuildCli(fake)

        const code = await cli.Run(argv)

        assert.equal(code, ExitCode.Usage, argv.join(' '))
        assert.equal(fake.Sends.length, 0)
    }
})

test('approvals on one console whose bearer is rejected exits 77', async () =>
{
    const fake = new FakeConsole()
    fake.ListStatus = 401
    fake.ListBody = { error: 'invalid_token' }
    const { cli, io } = await BuildCli(fake)

    const code = await cli.Run(['platform', 'approvals'])

    assert.equal(code, ExitCode.Auth)
    assert.equal(JSON.parse(io.Out).errors[0].console, 'platform')
})

test('approvals on one older console (403) prints the error entry and exits 1, never crashing', async () =>
{
    const fake = new FakeConsole()
    fake.ListStatus = 403
    fake.ListBody = { error: 'forbidden' }
    const { cli, io } = await BuildCli(fake)

    const code = await cli.Run(['platform', 'approvals'])

    assert.equal(code, ExitCode.Error)
    const out = JSON.parse(io.Out)
    assert.deepEqual(out.approvals, [])
    assert.deepEqual(out.errors, [{ console: 'platform', error: 'ConsoleCallError: ConsoleClient: unexpected console status 403' }])
})

test('approvals across every console exits 0 and reports a failing console under errors', async () =>
{
    const fake = new FakeConsole()
    fake.ListStatus = 403
    fake.ListBody = { error: 'forbidden' }
    const { cli, io } = await BuildCli(fake)

    const code = await cli.Run(['approvals'])

    assert.equal(code, ExitCode.Executed)
    assert.equal(JSON.parse(io.Out).errors.length, 1)
})

test('approvals across every console reports a list with an unparseable date as an error entry, never crashing', async () =>
{
    const fake = new FakeConsole()
    fake.ListBody = { approvals: [{ id: 'ap_1', status: 'pending', action: 'platform.tenants.suspend', expiresAt: '2026-12-13T00:00:00.000Z', submittedAt: 'garbage' }] }
    const { cli, io } = await BuildCli(fake)

    const code = await cli.Run(['approvals'])

    assert.equal(code, ExitCode.Executed)
    assert.deepEqual(JSON.parse(io.Out), { approvals: [], errors: [{ console: 'platform', error: 'Error: ApprovalView: malformed approval document' }] })
})

test('--help prints usage to stdout and exits 0', async () =>
{
    const fake = new FakeConsole()
    const { cli, io } = await BuildCli(fake)

    const code = await cli.Run(['--help'])

    assert.equal(code, ExitCode.Executed)
    assert.match(io.Out, /pragmatic-act/)
    assert.match(io.Out, /approvals \[--status <s>\]/)
})

test('an unknown console exits 64', async () =>
{
    const fake = new FakeConsole()
    const { cli } = await BuildCli(fake)

    const code = await cli.Run(['ghost', 'tenants', 'resume', '--param', 'id=t1'])

    assert.equal(code, ExitCode.Usage)
})

test('leak test: neither the service token nor the request body ever reaches stdout or stderr', async () =>
{
    const scenarios: ReadonlyArray<readonly string[]> = [
        ['platform', 'tenants', 'resume', '--param', 'id=t1', '--body-file', 'b.json'],
        ['platform', 'tenants', 'suspend', '--param', 'id=t1', '--body-file', 'b.json'],
        ['platform', 'tenants', 'delete', '--param', 'id=t1', '--body-file', 'b.json'],
        ['platform', 'actions'],
        ['platform', 'approvals'],
        ['approvals', '--status', 'approved'],
    ]
    for (const argv of scenarios)
    {
        const fake = new FakeConsole()
        fake.OnAction = (_m, _p, _b, approval) =>
            argv.includes('suspend') && approval === undefined
                ? ({ status: 202, body: { approval: { id: 'ap_1', status: 'pending', action: 'platform.tenants.suspend', expiresAt: '2026-12-13T00:00:00.000Z' } } })
                : ({ status: 200, body: { applied: true } })
        fake.ListBody = OwnList.Body(SentinelBody)
        const { cli, io } = await BuildCli(fake)
        io.Files.set('b.json', Buffer.from(SentinelBody))

        await cli.Run(argv)

        assert.equal(io.Out.includes(SentinelToken), false, 'token in stdout for ' + argv.join(' '))
        assert.equal(io.Err.includes(SentinelToken), false, 'token in stderr for ' + argv.join(' '))
        assert.equal(io.Out.includes('SENTINEL-BODY'), false, 'body in stdout for ' + argv.join(' '))
        assert.equal(io.Err.includes('SENTINEL-BODY'), false, 'body in stderr for ' + argv.join(' '))
        assert.equal(io.Out.includes('"preview"'), false, 'preview key in stdout for ' + argv.join(' '))
    }
})
