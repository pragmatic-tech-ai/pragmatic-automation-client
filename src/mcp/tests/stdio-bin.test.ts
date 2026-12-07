import assert from 'node:assert/strict'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, describe, it } from 'node:test'

/** A finished child: its exit code and everything it wrote to each stream. */
class Finished
{
    public constructor(
        public readonly Code: number | null,
        public readonly Stdout: string,
        public readonly Stderr: string)
    {
    }
}

/** Spawns the real bin over real stdio (via the local tsx CLI, shell-free) and drives raw JSON-RPC lines. */
class BinHarness
{
    private static readonly ConfigEnv = 'PRAGMATIC_ACT_CONFIG'
    private static readonly BinRelative = '../../bin/pragmatic-act-mcp.ts'
    private static readonly TsxPackage = 'tsx/package.json'
    private static readonly TsxCliRelative = 'dist/cli.mjs'
    private static readonly Utf8 = 'utf8'
    private static readonly LifetimeMs = 60_000
    private static readonly Newline = '\n'

    private readonly child: ChildProcessWithoutNullStreams
    private readonly done: Promise<Finished>
    private stdout = ''
    private stderr = ''
    private readonly waiters: Array<() => void> = []

    public constructor(configPath: string)
    {
        const B = BinHarness
        const here = dirname(fileURLToPath(import.meta.url))
        const tsxCli = join(dirname(createRequire(import.meta.url).resolve(B.TsxPackage)), B.TsxCliRelative)
        this.child = spawn(process.execPath, [tsxCli, resolve(here, B.BinRelative)], { env: { ...process.env, [B.ConfigEnv]: configPath } })
        this.child.stdout.setEncoding(B.Utf8)
        this.child.stderr.setEncoding(B.Utf8)
        this.child.stdout.on('data', (d: string) =>
        {
            this.stdout += d
            this.waiters.splice(0).forEach(w => w())
        })
        this.child.stderr.on('data', (d: string) =>
        {
            this.stderr += d
        })
        const timer = setTimeout(() => this.child.kill(), B.LifetimeMs)
        this.done = new Promise<Finished>(res => this.child.on('close', code =>
        {
            clearTimeout(timer)
            res(new Finished(code, this.stdout, this.stderr))
        }))
    }

    public Send(message: object): void
    {
        this.child.stdin.write(JSON.stringify(message) + BinHarness.Newline)
    }

    /** Resolves with the response carrying `id` once it has arrived on stdout. */
    public async Response(id: number): Promise<any>
    {
        for (;;)
        {
            const hit = this.Lines().map(l => JSON.parse(l)).find(m => m.id === id)
            if (hit !== undefined)
            {
                return hit
            }
            await new Promise<void>(res =>
            {
                this.waiters.push(res)
                this.done.then(() => res())
            })
            if (this.child.exitCode !== null && this.Lines().every(l => JSON.parse(l).id !== id))
            {
                throw new Error('child exited before response ' + id + ': ' + this.stderr)
            }
        }
    }

    public Finish(): Promise<Finished>
    {
        this.child.stdin.end()
        return this.done
    }

    public Wait(): Promise<Finished>
    {
        return this.done
    }

    private Lines(): string[]
    {
        return this.stdout.split(BinHarness.Newline).filter(l => l.length > 0)
    }
}

/** The literals of the stdio session: one home, so the requests and the assertions cannot drift. */
class StdioSession
{
    public static readonly JsonRpc = '2.0'
    public static readonly ProtocolVersion = '2025-03-26'
    public static readonly Initialize = 'initialize'
    public static readonly Initialized = 'notifications/initialized'
    public static readonly ToolsList = 'tools/list'
    public static readonly ToolsCall = 'tools/call'
    public static readonly InvokeTool = 'invoke'
    public static readonly ToolNames: readonly string[] = ['list_actions', 'invoke', 'get_approval', 'list_approvals']
    public static readonly Instructions = 'Pragmatic act: when invoke returns queued, show the owner the approval link (outcome.approval.link) so they can approve it in the console as themselves; never claim a queued action ran. At the start of a session, call list_approvals once and tell the owner which approvals were resolved (approved, refused, expired) or are still pending since you last checked, with their links. To run an approved action, call invoke again with the same arguments plus approval_id.'
    public static readonly UnknownConsole = 'nope'
    public static readonly UnknownConsolePattern = /nope/
    public static readonly AnyAction = 'x.y'
    public static readonly MissingTool = 'missing tool '
    public static readonly TempPrefix = 'act-mcp-'
    public static readonly ConfigFile = 'act.json'
    public static readonly KeyFile = 'sa.json'
    public static readonly MissingConfigFile = 'does-not-exist.json'
    public static readonly Loopback = 'http://127.0.0.1:1'
    public static readonly UsageExit = 64

    public static Config(keyFile: string): unknown
    {
        const S = StdioSession
        return {
            kms: { project: 'p', location: 'l', keyRing: 'r', cryptoKey: 'k', cryptoKeyVersion: '1', serviceAccountKeyFile: keyFile },
            consoles: { local: { kind: 'tenant', baseUrl: S.Loopback, resource: 'res', issuer: S.Loopback, clientId: 'cid', consoleUrl: S.Loopback } },
        }
    }
}

describe('pragmatic-act-mcp bin over real stdio', () =>
{
    let dir = ''
    let configPath = ''

    before(async () =>
    {
        dir = await mkdtemp(join(tmpdir(), StdioSession.TempPrefix))
        configPath = join(dir, StdioSession.ConfigFile)
        const keyFile = join(dir, StdioSession.KeyFile)
        await writeFile(configPath, JSON.stringify(StdioSession.Config(keyFile)))
    })

    after(async () =>
    {
        await rm(dir, { recursive: true, force: true })
    })

    it('announces the exact instructions, lists the four tools, reports an unknown console as an error result, and keeps stdout pure JSON-RPC', async () =>
    {
        const S = StdioSession
        const bin = new BinHarness(configPath)
        bin.Send({ jsonrpc: S.JsonRpc, id: 1, method: S.Initialize, params: { protocolVersion: S.ProtocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '0' } } })
        const init = await bin.Response(1)
        assert.equal(init.result.instructions, S.Instructions)
        bin.Send({ jsonrpc: S.JsonRpc, method: S.Initialized })
        bin.Send({ jsonrpc: S.JsonRpc, id: 2, method: S.ToolsList })
        const list = await bin.Response(2)
        const names = list.result.tools.map((t: { name: string }) => t.name)
        for (const expected of S.ToolNames)
        {
            assert.ok(names.includes(expected), S.MissingTool + expected)
        }
        bin.Send({ jsonrpc: S.JsonRpc, id: 3, method: S.ToolsCall, params: { name: S.InvokeTool, arguments: { console: S.UnknownConsole, action: S.AnyAction } } })
        const call = await bin.Response(3)
        assert.equal(call.result.isError, true)
        assert.match(call.result.content[0].text, S.UnknownConsolePattern)
        bin.Send({ jsonrpc: S.JsonRpc, id: 4, method: S.ToolsList })
        await bin.Response(4)

        const finished = await bin.Finish()
        const lines = finished.Stdout.split('\n').filter(l => l.length > 0)
        assert.ok(lines.length >= 4)
        for (const line of lines)
        {
            assert.equal(JSON.parse(line).jsonrpc, S.JsonRpc)
        }
    })

    it('exits 64 with a stderr message and an empty stdout when the config file is missing', async () =>
    {
        const bin = new BinHarness(join(dir, StdioSession.MissingConfigFile))
        const finished = await bin.Wait()
        assert.equal(finished.Code, StdioSession.UsageExit)
        assert.ok(finished.Stderr.length > 0)
        assert.equal(finished.Stdout, '')
    })
})
