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

describe('pragmatic-act-mcp bin over real stdio', () =>
{
    let dir = ''
    let configPath = ''

    before(async () =>
    {
        dir = await mkdtemp(join(tmpdir(), 'act-mcp-'))
        configPath = join(dir, 'act.json')
        const keyFile = join(dir, 'sa.json')
        await writeFile(configPath, JSON.stringify({
            kms: { project: 'p', location: 'l', keyRing: 'r', cryptoKey: 'k', cryptoKeyVersion: '1', serviceAccountKeyFile: keyFile },
            consoles: { local: { kind: 'tenant', baseUrl: 'http://127.0.0.1:1', resource: 'res', issuer: 'http://127.0.0.1:1', clientId: 'cid', consoleUrl: 'http://127.0.0.1:1' } },
        }))
    })

    after(async () =>
    {
        await rm(dir, { recursive: true, force: true })
    })

    it('lists the three tools, reports an unknown console as an error result, and keeps stdout pure JSON-RPC', async () =>
    {
        const bin = new BinHarness(configPath)
        bin.Send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } } })
        await bin.Response(1)
        bin.Send({ jsonrpc: '2.0', method: 'notifications/initialized' })
        bin.Send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
        const list = await bin.Response(2)
        const names = list.result.tools.map((t: { name: string }) => t.name)
        for (const expected of ['list_actions', 'invoke', 'get_approval'])
        {
            assert.ok(names.includes(expected), 'missing tool ' + expected)
        }
        bin.Send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'invoke', arguments: { console: 'nope', action: 'x.y' } } })
        const call = await bin.Response(3)
        assert.equal(call.result.isError, true)
        assert.match(call.result.content[0].text, /nope/)
        bin.Send({ jsonrpc: '2.0', id: 4, method: 'tools/list' })
        await bin.Response(4)

        const finished = await bin.Finish()
        const lines = finished.Stdout.split('\n').filter(l => l.length > 0)
        assert.ok(lines.length >= 4)
        for (const line of lines)
        {
            assert.equal(JSON.parse(line).jsonrpc, '2.0')
        }
    })

    it('exits 64 with a stderr message and an empty stdout when the config file is missing', async () =>
    {
        const bin = new BinHarness(join(dir, 'does-not-exist.json'))
        const finished = await bin.Wait()
        assert.equal(finished.Code, 64)
        assert.ok(finished.Stderr.length > 0)
        assert.equal(finished.Stdout, '')
    })
})
