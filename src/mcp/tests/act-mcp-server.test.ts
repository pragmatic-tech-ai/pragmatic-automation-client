import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { ActRunner } from '../../act/act-runner.js'
import { ActMcpServer } from '../act-mcp-server.js'
import { ActStack } from '../../tests/act-fakes.js'

const SentinelBody = { code: 'SENTINEL-BODY-91c2' }

async function Connect(runner: ActRunner): Promise<Client>
{
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await new ActMcpServer(runner).Start(serverTransport)
    const client = new Client({ name: 'test', version: '0' })
    await client.connect(clientTransport)
    return client
}

async function Call(client: Client, name: string, args: Record<string, unknown>): Promise<CallToolResult>
{
    return await client.callTool({ name, arguments: args }) as CallToolResult
}

function Structured(result: CallToolResult): Record<string, unknown>
{
    assert.notEqual(result.isError, true)
    return result.structuredContent as Record<string, unknown>
}

function ErrorText(result: CallToolResult): string
{
    assert.equal(result.isError, true)
    const first = (result.content as { type: string, text: string }[])[0]
    return first.text
}

test('tools/list returns exactly the three tools with their input schemas', async () =>
{
    const stack = await ActStack.Start()
    try
    {
        const client = await Connect(stack.Runner())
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
        const client = await Connect(stack.Runner())

        const all = Structured(await Call(client, 'list_actions', {}))
        assert.deepEqual(all.consoles, [{ name: 'platform', kind: 'platform', consoleUrl: 'https://admin.pragmatic-tech.ai' }])
        assert.equal((all.actions as unknown[]).length, 3)
        assert.deepEqual(all.errors, [])

        const filtered = Structured(await Call(client, 'list_actions', { console: 'platform', query: 'suspend' }))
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

test('invoke on an Autonomous action executes', async () =>
{
    const stack = await ActStack.Start()
    try
    {
        const client = await Connect(stack.Runner())
        const result = Structured(await Call(client, 'invoke', { console: 'platform', action: ActStack.AutonomousAction }))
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
        const client = await Connect(stack.Runner())
        const before = stack.MutatingCalls
        const result = Structured(await Call(client, 'invoke', { console: 'platform', action: ActStack.NoneAction, params: { id: 't1' } }))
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
        const client = await Connect(stack.Runner())

        const queued = Structured(await Call(client, 'invoke', { console: 'platform', action: ActStack.SupervisedAction, params: { id: 't1' }, body: { reason: 'cleanup', force: true } }))
        assert.equal(queued.kind, 'queued')
        const approval = queued.approval as { id: string }
        const next = queued.next as string
        assert.ok(next.includes(approval.id), 'next carries the approval id')

        const view = Structured(await Call(client, 'get_approval', { console: 'platform', approval_id: approval.id }))
        assert.equal('preview' in view, false)
        assert.equal(view.id, approval.id)

        const redeemed = Structured(await Call(client, 'invoke', { console: 'platform', action: ActStack.SupervisedAction, params: { id: 't1' }, body: { force: true, reason: 'cleanup' }, approval_id: approval.id }))
        assert.equal(redeemed.kind, 'executed')
        assert.deepEqual(redeemed.body, { applied: true, actor: 'agent:coordinator' })

        const again = Structured(await Call(client, 'invoke', { console: 'platform', action: ActStack.SupervisedAction, params: { id: 't1' }, body: { reason: 'cleanup', force: true }, approval_id: approval.id }))
        assert.equal(again.kind, 'conflict')
        assert.equal(again.reason, 'used')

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
        const client = await Connect(stack.Runner())
        const before = stack.MutatingCalls

        const badParam = await Call(client, 'invoke', { console: 'platform', action: ActStack.SupervisedAction, params: { id: 123 } })
        assert.equal(badParam.isError, true)

        const badBody = await Call(client, 'invoke', { console: 'platform', action: ActStack.AutonomousAction, body: 'not-an-object' })
        assert.equal(badBody.isError, true)

        const unknownConsole = ErrorText(await Call(client, 'invoke', { console: 'ghost', action: ActStack.AutonomousAction }))
        assert.ok(unknownConsole.includes('ghost'), 'names the unknown console')

        const unknownAction = ErrorText(await Call(client, 'invoke', { console: 'platform', action: 'platform.tenants.frobnicate' }))
        assert.ok(unknownAction.includes('platform.tenants.frobnicate'), 'names the unknown action')

        const missingParam = ErrorText(await Call(client, 'invoke', { console: 'platform', action: ActStack.SupervisedAction }))
        assert.ok(missingParam.includes('id'), 'names the missing param')

        assert.equal(stack.MutatingCalls, before)
        await client.close()
    }
    finally
    {
        await stack.Stop()
    }
})

test('no path leaks the bearer token or a request body into tool errors or stderr', async () =>
{
    const stack = await ActStack.Start(ActStack.SentinelToken)
    const original = process.stderr.write.bind(process.stderr)
    let captured = ''
    process.stderr.write = ((chunk: string | Uint8Array): boolean =>
    {
        captured += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
        return true
    }) as typeof process.stderr.write
    const texts: string[] = []
    try
    {
        const client = await Connect(stack.Runner())
        const calls: { name: string, args: Record<string, unknown> }[] = [
            { name: 'list_actions', args: {} },
            { name: 'invoke', args: { console: 'platform', action: ActStack.AutonomousAction, body: SentinelBody } },
            { name: 'invoke', args: { console: 'platform', action: ActStack.SupervisedAction, params: { id: 't1' }, body: SentinelBody } },
            { name: 'invoke', args: { console: 'ghost', action: ActStack.AutonomousAction, body: SentinelBody } },
            { name: 'get_approval', args: { console: 'platform', approval_id: 'ap_whatever' } },
        ]
        for (const call of calls)
        {
            const result = await Call(client, call.name, call.args)
            if (result.isError === true)
            {
                texts.push((result.content as { text: string }[]).map(c => c.text).join('\n'))
            }
        }
        await client.close()
    }
    finally
    {
        process.stderr.write = original
    }
    const haystack = texts.join('\n') + '\n' + captured
    assert.equal(haystack.includes(ActStack.SentinelToken), false, 'the bearer token never appears in an error or on stderr')
    assert.equal(haystack.includes('SENTINEL-BODY-91c2'), false, 'the request body never appears in an error or on stderr')
    assert.ok(texts.length > 0, 'the leak stack drove at least one error path')
    await stack.Stop()
})
