import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { ActRunner } from '../../act/act-runner.js'
import { ActMcpServer } from '../act-mcp-server.js'
import { ActStack } from '../../tests/act-fakes.js'

/** The wiring and assertion helpers for the MCP tests, kept as a class so the test module declares no free functions or data. */
class McpTestHarness
{
    public static readonly SentinelBody = { code: 'SENTINEL-BODY-91c2' }
    public static readonly SentinelBodyMarker = 'SENTINEL-BODY-91c2'
    public static readonly SentinelTokenControl = 'SENTINEL-TOKEN-7f3a'

    private static readonly ClientName = 'test'
    private static readonly ClientVersion = '0'
    private static readonly ExecutedKind = 'executed'
    private static readonly KindField = 'kind'
    private static readonly BodyField = 'body'

    /** An MCP `Client` connected to an `ActMcpServer` over an in-memory transport pair. */
    public static async Connect(runner: ActRunner): Promise<Client>
    {
        const H = McpTestHarness
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        await new ActMcpServer(runner).Start(serverTransport)
        const client = new Client({ name: H.ClientName, version: H.ClientVersion })
        await client.connect(clientTransport)
        return client
    }

    /** Call a tool, pinning the result to `CallToolResult` (callTool's default return is a broader compatibility union). */
    public static async Call(client: Client, name: string, args: Record<string, unknown>): Promise<CallToolResult>
    {
        return await client.callTool({ name, arguments: args }) as CallToolResult
    }

    /** The structured document of a success result (asserts it is not an error). */
    public static Structured(result: CallToolResult): Record<string, unknown>
    {
        assert.notEqual(result.isError, true)
        return result.structuredContent as Record<string, unknown>
    }

    /** The text of an error result (asserts it is an error). */
    public static ErrorText(result: CallToolResult): string
    {
        assert.equal(result.isError, true)
        return (result.content as { type: string, text: string }[])[0].text
    }

    /** True when the structured outcome's kind is `executed`. */
    public static IsExecuted(structured: Record<string, unknown>): boolean
    {
        return structured[McpTestHarness.KindField] === McpTestHarness.ExecutedKind
    }

    /** The outcome document with its `body` dropped — the part of an executed result that may NOT carry caller content. */
    public static WithoutBody(structured: Record<string, unknown>): Record<string, unknown>
    {
        return { ...structured, [McpTestHarness.BodyField]: undefined }
    }
}

test('tools/list returns exactly the three tools with their input schemas', async () =>
{
    const stack = await ActStack.Start()
    try
    {
        const client = await McpTestHarness.Connect(stack.Runner())
        const listed = await client.listTools()
        const names = listed.tools.map(t => t.name).sort()
        assert.deepEqual(names, ['get_approval', 'invoke', 'list_actions'])

        const byName = new Map(listed.tools.map(t => [t.name, t.inputSchema as { properties?: Record<string, unknown>, required?: string[] }]))

        const list = byName.get('list_actions')!
        assert.deepEqual(Object.keys(list.properties ?? {}).sort(), ['console', 'query'])
        assert.deepEqual((list.required ?? []).sort(), [])

        const invoke = byName.get('invoke')!
        assert.deepEqual(Object.keys(invoke.properties ?? {}).sort(), ['action', 'approval_id', 'body', 'console', 'params'])
        assert.deepEqual((invoke.required ?? []).sort(), ['action', 'console'])

        const approval = byName.get('get_approval')!
        assert.deepEqual(Object.keys(approval.properties ?? {}).sort(), ['approval_id', 'console'])
        assert.deepEqual((approval.required ?? []).sort(), ['approval_id', 'console'])

        await client.close()
    }
    finally
    {
        await stack.Stop()
    }
})

test('list_actions returns consoles, actions and errors, filtered by console and query', async () =>
{
    const stack = await ActStack.Start()
    try
    {
        const client = await McpTestHarness.Connect(stack.Runner())

        const all = McpTestHarness.Structured(await McpTestHarness.Call(client, 'list_actions', {}))
        assert.deepEqual(all.consoles, [{ name: 'platform', kind: 'platform', consoleUrl: 'https://admin.pragmatic-tech.ai' }])
        assert.equal((all.actions as unknown[]).length, 3)
        assert.deepEqual(all.errors, [])

        const filtered = McpTestHarness.Structured(await McpTestHarness.Call(client, 'list_actions', { console: 'platform', query: 'suspend' }))
        const actions = filtered.actions as { action: string, method: string, ceiling: string, level: string }[]
        assert.equal(actions.length, 1)
        assert.equal(actions[0].action, ActStack.SupervisedAction)
        assert.equal(actions[0].method, 'POST')
        assert.equal(actions[0].ceiling, 'supervised')

        await client.close()
    }
    finally
    {
        await stack.Stop()
    }
})

test('list_actions scopes the consoles listing to the requested console', async () =>
{
    const stack = await ActStack.Start()
    try
    {
        const client = await McpTestHarness.Connect(stack.Runner('secondary'))

        const all = McpTestHarness.Structured(await McpTestHarness.Call(client, 'list_actions', {}))
        const allConsoles = (all.consoles as { name: string }[]).map(c => c.name).sort()
        assert.deepEqual(allConsoles, ['platform', 'secondary'])

        const filtered = McpTestHarness.Structured(await McpTestHarness.Call(client, 'list_actions', { console: 'platform' }))
        const filteredConsoles = filtered.consoles as { name: string }[]
        assert.equal(filteredConsoles.length, 1)
        assert.equal(filteredConsoles[0].name, 'platform')
        assert.ok((filtered.actions as { console: string }[]).every(a => a.console === 'platform'), 'actions stay scoped too')

        await client.close()
    }
    finally
    {
        await stack.Stop()
    }
})

test('invoke on an Autonomous action executes', async () =>
{
    const stack = await ActStack.Start()
    try
    {
        const client = await McpTestHarness.Connect(stack.Runner())
        const result = McpTestHarness.Structured(await McpTestHarness.Call(client, 'invoke', { console: 'platform', action: ActStack.AutonomousAction }))
        assert.equal(result.kind, 'executed')
        assert.equal(result.local, false)
        assert.deepEqual(result.body, { applied: true, actor: 'agent:coordinator' })
        await client.close()
    }
    finally
    {
        await stack.Stop()
    }
})

test('invoke on a local None refuses without any console call', async () =>
{
    const stack = await ActStack.Start()
    try
    {
        const client = await McpTestHarness.Connect(stack.Runner())
        const before = stack.MutatingCalls
        const result = McpTestHarness.Structured(await McpTestHarness.Call(client, 'invoke', { console: 'platform', action: ActStack.NoneAction, params: { id: 't1' } }))
        assert.equal(result.kind, 'refused')
        assert.equal(result.local, true)
        assert.equal(result.ceiling, 'none')
        assert.equal(stack.MutatingCalls, before)
        await client.close()
    }
    finally
    {
        await stack.Stop()
    }
})

test('supervised: queue, approve, redeem a reordered body executes once, then a used conflict', async () =>
{
    const stack = await ActStack.Start()
    try
    {
        const client = await McpTestHarness.Connect(stack.Runner())

        const queued = McpTestHarness.Structured(await McpTestHarness.Call(client, 'invoke', { console: 'platform', action: ActStack.SupervisedAction, params: { id: 't1' }, body: { reason: 'cleanup', force: true } }))
        assert.equal(queued.kind, 'queued')
        const approval = queued.approval as { id: string }
        const next = queued.next as string
        assert.ok(next.includes(approval.id), 'next carries the approval id')

        const view = McpTestHarness.Structured(await McpTestHarness.Call(client, 'get_approval', { console: 'platform', approval_id: approval.id }))
        assert.equal('preview' in view, false)
        assert.equal(view.id, approval.id)

        const redeemed = McpTestHarness.Structured(await McpTestHarness.Call(client, 'invoke', { console: 'platform', action: ActStack.SupervisedAction, params: { id: 't1' }, body: { force: true, reason: 'cleanup' }, approval_id: approval.id }))
        assert.equal(redeemed.kind, 'executed')
        assert.deepEqual(redeemed.body, { applied: true, actor: 'agent:coordinator' })

        const again = McpTestHarness.Structured(await McpTestHarness.Call(client, 'invoke', { console: 'platform', action: ActStack.SupervisedAction, params: { id: 't1' }, body: { reason: 'cleanup', force: true }, approval_id: approval.id }))
        assert.equal(again.kind, 'conflict')
        assert.equal(again.reason, 'used')

        await client.close()
    }
    finally
    {
        await stack.Stop()
    }
})

test('a queued invoke shows the owner the console link in next and on the approval', async () =>
{
    const stack = await ActStack.Start()
    try
    {
        stack.ApprovalLink = 'https://admin.pragmatic-tech.ai/approvals/ap_link'
        const client = await McpTestHarness.Connect(stack.Runner())

        const queued = McpTestHarness.Structured(await McpTestHarness.Call(client, 'invoke', { console: 'platform', action: ActStack.SupervisedAction, params: { id: 't1' } }))
        assert.equal(queued.kind, 'queued')
        const approval = queued.approval as { id: string, link: string }
        assert.equal(approval.link, stack.ApprovalLink)
        const next = queued.next as string
        assert.ok(next.includes(stack.ApprovalLink), 'next shows the link')
        assert.ok(next.includes(approval.id), 'next carries the approval id')

        const view = McpTestHarness.Structured(await McpTestHarness.Call(client, 'get_approval', { console: 'platform', approval_id: approval.id }))
        assert.equal(view.link, stack.ApprovalLink)
        assert.equal('preview' in view, false)

        await client.close()
    }
    finally
    {
        await stack.Stop()
    }
})

test('a queued invoke from an older console (no link) falls back to the console URL plus the id, never undefined', async () =>
{
    const stack = await ActStack.Start()
    try
    {
        const client = await McpTestHarness.Connect(stack.Runner())

        const result = await McpTestHarness.Call(client, 'invoke', { console: 'platform', action: ActStack.SupervisedAction, params: { id: 't1' } })
        const queued = McpTestHarness.Structured(result)
        assert.equal(queued.kind, 'queued')
        const approval = queued.approval as Record<string, unknown>
        assert.equal('link' in approval, false)
        const next = queued.next as string
        assert.ok(next.includes('https://admin.pragmatic-tech.ai') && next.includes(approval.id as string), next)
        assert.equal(JSON.stringify(result).includes('undefined'), false)

        await client.close()
    }
    finally
    {
        await stack.Stop()
    }
})

test('bad args surface as isError and make no mutating call', async () =>
{
    const stack = await ActStack.Start()
    try
    {
        const client = await McpTestHarness.Connect(stack.Runner())
        const before = stack.MutatingCalls

        const badParam = await McpTestHarness.Call(client, 'invoke', { console: 'platform', action: ActStack.SupervisedAction, params: { id: 123 } })
        assert.equal(badParam.isError, true)

        const badBody = await McpTestHarness.Call(client, 'invoke', { console: 'platform', action: ActStack.AutonomousAction, body: 'not-an-object' })
        assert.equal(badBody.isError, true)

        const unknownConsole = McpTestHarness.ErrorText(await McpTestHarness.Call(client, 'invoke', { console: 'ghost', action: ActStack.AutonomousAction }))
        assert.ok(unknownConsole.includes('ghost'), 'names the unknown console')

        const unknownAction = McpTestHarness.ErrorText(await McpTestHarness.Call(client, 'invoke', { console: 'platform', action: 'platform.tenants.frobnicate' }))
        assert.ok(unknownAction.includes('platform.tenants.frobnicate'), 'names the unknown action')

        const missingParam = McpTestHarness.ErrorText(await McpTestHarness.Call(client, 'invoke', { console: 'platform', action: ActStack.SupervisedAction }))
        assert.ok(missingParam.includes('id'), 'names the missing param')

        assert.equal(stack.MutatingCalls, before)
        await client.close()
    }
    finally
    {
        await stack.Stop()
    }
})

test('the sentinel body appears only in an executed response, and the real bearer never surfaces, across success, queued and error paths', async () =>
{
    const H = McpTestHarness
    const stack = await ActStack.Start()
    const original = process.stderr.write.bind(process.stderr)
    let captured = ''
    process.stderr.write = ((chunk: string | Uint8Array): boolean =>
    {
        captured += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
        return true
    }) as typeof process.stderr.write

    const executedBodies: string[] = []
    const everywhereElse: string[] = []
    let bearer = ''
    try
    {
        const client = await H.Connect(stack.Runner())

        const executed = await H.Call(client, 'invoke', { console: 'platform', action: ActStack.AutonomousAction, body: H.SentinelBody })
        const queued = await H.Call(client, 'invoke', { console: 'platform', action: ActStack.SupervisedAction, params: { id: 't1' }, body: H.SentinelBody })
        const approvalId = (H.Structured(queued).approval as { id: string }).id
        const view = await H.Call(client, 'get_approval', { console: 'platform', approval_id: approvalId })
        const redeemed = await H.Call(client, 'invoke', { console: 'platform', action: ActStack.SupervisedAction, params: { id: 't1' }, body: H.SentinelBody, approval_id: approvalId })
        const errored = await H.Call(client, 'invoke', { console: 'ghost', action: ActStack.AutonomousAction, body: H.SentinelBody })

        for (const result of [executed, queued, view, redeemed, errored])
        {
            if (result.isError === true)
            {
                everywhereElse.push(H.ErrorText(result))
                continue
            }
            const structured = H.Structured(result)
            if (H.IsExecuted(structured))
            {
                executedBodies.push(JSON.stringify(structured.body ?? null))
                everywhereElse.push(JSON.stringify(H.WithoutBody(structured)))
            }
            else
            {
                everywhereElse.push(JSON.stringify(structured))
            }
        }

        bearer = stack.LastBearer
        await client.close()
    }
    finally
    {
        process.stderr.write = original
    }
    await stack.Stop()

    const forbidden = everywhereElse.join('\n') + '\n' + captured
    const everything = forbidden + '\n' + executedBodies.join('\n')

    assert.ok(executedBodies.some(b => b.includes(H.SentinelBodyMarker)), 'the executed response carried the sentinel body (the allowed carve-out)')
    assert.equal(forbidden.includes(H.SentinelBodyMarker), false, 'the sentinel body appears nowhere but an executed body — not in queued/error structured output nor stderr')
    assert.ok(bearer.length > 0 && bearer.includes('.'), 'captured the real minted JWT bearer from the console')
    assert.equal(everything.includes(bearer), false, 'the real minted bearer never surfaces in any tool result or stderr')
    assert.equal(everything.includes(H.SentinelTokenControl), false, 'negative control: the literal sentinel token appears nowhere')
})
