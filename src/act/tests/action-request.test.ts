import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ActionRequest } from '../action-request.js'
import { ActUsageError } from '../act-usage-error.js'
import { CatalogueAction, AutomationLevel } from '../action-catalogue.js'

class RequestFixture
{
    public static readonly ResetPattern = '/api/operators/:id/password-reset'
    public static readonly ReorderedA = '{"b":1,"a":{"d":2,"c":3}}'
    public static readonly ReorderedB = '{"a":{"c":3,"d":2},"b":1}'

    public static Action(pattern: string): CatalogueAction
    {
        return new CatalogueAction('platform.operators.reset-password', 'POST', pattern, AutomationLevel.None, AutomationLevel.None)
    }
}

test('path params are filled with encodeURIComponent', () =>
{
    const request = ActionRequest.Build(RequestFixture.Action(RequestFixture.ResetPattern), new Map([['id', 'a b/c']]), undefined)

    assert.equal(request.Method, 'POST')
    assert.equal(request.Path, '/api/operators/a%20b%2Fc/password-reset')
    assert.equal(request.Body, undefined)
})

test('a missing path param throws an ActUsageError naming it', () =>
{
    assert.throws(
        () => ActionRequest.Build(RequestFixture.Action(RequestFixture.ResetPattern), new Map(), undefined),
        (err: unknown) => err instanceof ActUsageError && err.message.includes('id'))
})

test('an extra param throws an ActUsageError naming it', () =>
{
    assert.throws(
        () => ActionRequest.Build(RequestFixture.Action(RequestFixture.ResetPattern), new Map([['id', 'x'], ['surplus', 'y']]), undefined),
        (err: unknown) => err instanceof ActUsageError && err.message.includes('surplus'))
})

test('an empty param value throws an ActUsageError naming it', () =>
{
    assert.throws(
        () => ActionRequest.Build(RequestFixture.Action(RequestFixture.ResetPattern), new Map([['id', '']]), undefined),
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

test('Build freezes reordered bodies to equal canonical bytes', () =>
{
    const first = ActionRequest.Build(RequestFixture.Action(RequestFixture.ResetPattern), new Map([['id', 'x']]), Buffer.from(RequestFixture.ReorderedA))
    const second = ActionRequest.Build(RequestFixture.Action(RequestFixture.ResetPattern), new Map([['id', 'x']]), Buffer.from(RequestFixture.ReorderedB))

    assert.deepEqual(Buffer.from(first.Body!), Buffer.from(second.Body!))
})

test('FromValue over a reordered object matches Build over the text', () =>
{
    const built = ActionRequest.Build(RequestFixture.Action(RequestFixture.ResetPattern), new Map([['id', 'x']]), Buffer.from(RequestFixture.ReorderedA))
    const fromValue = ActionRequest.FromValue(RequestFixture.Action(RequestFixture.ResetPattern), new Map([['id', 'x']]), JSON.parse(RequestFixture.ReorderedB))

    assert.equal(fromValue.Path, built.Path)
    assert.deepEqual(Buffer.from(fromValue.Body!), Buffer.from(built.Body!))
})

test('FromValue with an undefined body has no Body', () =>
{
    assert.equal(ActionRequest.FromValue(RequestFixture.Action(RequestFixture.ResetPattern), new Map([['id', 'x']]), undefined).Body, undefined)
})

test('FromValue rejects a string, number or null body without echoing it', () =>
{
    for (const bad of ['s3cret-value', 42, null])
    {
        assert.throws(
            () => ActionRequest.FromValue(RequestFixture.Action(RequestFixture.ResetPattern), new Map([['id', 'x']]), bad),
            (err: unknown) => err instanceof ActUsageError && !err.message.includes('s3cret-value') && !err.message.includes('42'))
    }
})

test('Build and FromValue agree on reordered bodies carrying a __proto__ key', () =>
{
    const textA = '{"__proto__":1,"a":2}'
    const textB = '{"a":2,"__proto__":1}'
    const first = ActionRequest.Build(RequestFixture.Action(RequestFixture.ResetPattern), new Map([['id', 'x']]), Buffer.from(textA))
    const second = ActionRequest.Build(RequestFixture.Action(RequestFixture.ResetPattern), new Map([['id', 'x']]), Buffer.from(textB))
    const viaValue = ActionRequest.FromValue(RequestFixture.Action(RequestFixture.ResetPattern), new Map([['id', 'x']]), JSON.parse(textB))

    assert.equal(Buffer.from(first.Body!).toString('utf8'), textA)
    assert.deepEqual(Buffer.from(first.Body!), Buffer.from(second.Body!))
    assert.deepEqual(Buffer.from(first.Body!), Buffer.from(viaValue.Body!))
})
