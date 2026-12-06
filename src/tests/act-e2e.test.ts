import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OutcomeKind } from '../act/act-outcome.js'
import { ActStack } from './act-fakes.js'

test('the whole chain: a Supervised action queues, is approved, and redeems to execute exactly once', async () =>
{
    const stack = await ActStack.Start()
    try
    {
        const runner = stack.Runner()
        const body = Buffer.from('{ "reason": "cleanup", "force": true }')

        const outcome = await runner.Invoke(ActStack.ConsoleName, ActStack.SupervisedAction, new Map([['id', 't1']]), body, { Wait: true, PollMs: 5, TimeoutMs: 900000 })

        assert.equal(outcome.Kind, OutcomeKind.Executed)
        assert.deepEqual(outcome.Body, { applied: true, actor: 'agent:coordinator' })

        const again = await runner.Invoke(ActStack.ConsoleName, ActStack.SupervisedAction, new Map([['id', 't1']]), body, { Wait: false, ApprovalId: stack.LastApprovalId })
        assert.equal(again.Kind, OutcomeKind.Conflict)
        assert.equal(again.Reason, 'used')
    }
    finally
    {
        await stack.Stop()
    }
})
