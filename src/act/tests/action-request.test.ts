import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ActionRequest } from '../action-request.js'
import { ActUsageError } from '../act-usage-error.js'
import { CatalogueAction, AutomationLevel } from '../action-catalogue.js'

function Action(pattern: string): CatalogueAction
{
    return new CatalogueAction('platform.operators.reset-password', 'POST', pattern, AutomationLevel.None, AutomationLevel.None)
}

const ResetPattern = '/api/operators/:id/password-reset'

test('path params are filled with encodeURIComponent', () =>
{
    const request = ActionRequest.Build(Action(ResetPattern), new Map([['id', 'a b/c']]), undefined)

    assert.equal(request.Method, 'POST')
    assert.equal(request.Path, '/api/operators/a%20b%2Fc/password-reset')
    assert.equal(request.Body, undefined)
})

test('a missing path param throws an ActUsageError naming it', () =>
{
    assert.throws(
        () => ActionRequest.Build(Action(ResetPattern), new Map(), undefined),
        (err: unknown) => err instanceof ActUsageError && err.message.includes('id'))
})

test('an extra param throws an ActUsageError naming it', () =>
{
    assert.throws(
        () => ActionRequest.Build(Action(ResetPattern), new Map([['id', 'x'], ['surplus', 'y']]), undefined),
        (err: unknown) => err instanceof ActUsageError && err.message.includes('surplus'))
})

test('an empty param value throws an ActUsageError naming it', () =>
{
    assert.throws(
        () => ActionRequest.Build(Action(ResetPattern), new Map([['id', '']]), undefined),
        (err: unknown) => err instanceof ActUsageError && err.message.includes('id'))
})

test('semantically equal JSON bodies with different whitespace freeze to identical bytes', () =>
{
    const action = new CatalogueAction('platform.tenants.suspend', 'POST', '/api/tenants/apply', AutomationLevel.Autonomous, AutomationLevel.Autonomous)
    const a = ActionRequest.Build(action, new Map(), Buffer.from('{"name":"acme","tier":2}'))
    const b = ActionRequest.Build(action, new Map(), Buffer.from('{ "name": "acme",\n  "tier": 2 }'))

    assert.notEqual(a.Body, undefined)
    assert.equal(Buffer.compare(Buffer.from(a.Body!), Buffer.from(b.Body!)), 0)
})

test('an invalid JSON body throws an ActUsageError whose message does not echo the body', () =>
{
    const action = new CatalogueAction('platform.tenants.suspend', 'POST', '/api/tenants/apply', AutomationLevel.Autonomous, AutomationLevel.Autonomous)
    const secret = '{"code":"SENTINEL-NOT-JSON"'

    assert.throws(
        () => ActionRequest.Build(action, new Map(), Buffer.from(secret)),
        (err: unknown) => err instanceof ActUsageError && !err.message.includes('SENTINEL'))
})
