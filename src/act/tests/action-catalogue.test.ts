import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ActionCatalogue, AutomationLevel } from '../action-catalogue.js'
import { ConsoleKind } from '../act-config.js'

function Body(actions: unknown[]): unknown
{
    return { actions }
}

const Suspend = { action: 'platform.tenants.suspend', method: 'POST', pattern: '/api/tenants/:id/suspend', ceiling: 'supervised', level: 'supervised' }
const Resume = { action: 'platform.tenants.resume', method: 'POST', pattern: '/api/tenants/:id/resume', ceiling: 'autonomous', level: 'autonomous' }
const OperatorsMutate = { action: 'platform.operators.mutate', method: 'POST', pattern: '/api/operators/:id', ceiling: 'supervised', level: 'supervised' }
const OperatorsReset = { action: 'platform.operators.reset-password', method: 'POST', pattern: '/api/operators/:id', ceiling: 'none', level: 'none' }

test('FromBody parses entries, splitting the action id into area and verb', () =>
{
    const catalogue = ActionCatalogue.FromBody(Body([Suspend]), ConsoleKind.Platform)

    const action = catalogue.Find('platform.tenants.suspend')
    assert.notEqual(action, undefined)
    assert.equal(action?.Method, 'POST')
    assert.equal(action?.Pattern, '/api/tenants/:id/suspend')
    assert.equal(action?.Ceiling, AutomationLevel.Supervised)
    assert.equal(action?.Level, AutomationLevel.Supervised)
    assert.equal(action?.Area, 'tenants')
    assert.equal(action?.Verb, 'suspend')
})

test('a variant entry and its route sibling both appear, sharing one pattern', () =>
{
    const catalogue = ActionCatalogue.FromBody(Body([OperatorsMutate, OperatorsReset]), ConsoleKind.Platform)

    assert.equal(catalogue.All().length, 2)
    assert.equal(catalogue.Find('platform.operators.mutate')?.Pattern, '/api/operators/:id')
    assert.equal(catalogue.Find('platform.operators.reset-password')?.Pattern, '/api/operators/:id')
    assert.equal(catalogue.Find('platform.operators.reset-password')?.Ceiling, AutomationLevel.None)
})

test('an entry whose id prefix does not match the console kind is refused', () =>
{
    assert.throws(() => ActionCatalogue.FromBody(Body([{ action: 'ledger.admin.invite', method: 'POST', pattern: '/api/admins', ceiling: 'supervised', level: 'supervised' }]), ConsoleKind.Platform))
})

test('a malformed body (actions not an array) is refused', () =>
{
    assert.throws(() => ActionCatalogue.FromBody({ actions: 'nope' }, ConsoleKind.Platform))
})

test('an entry with an unknown level is refused', () =>
{
    assert.throws(() => ActionCatalogue.FromBody(Body([{ action: 'platform.tenants.suspend', method: 'POST', pattern: '/x', ceiling: 'maybe', level: 'supervised' }]), ConsoleKind.Platform))
})

test('Search is a case-insensitive substring over the action id; empty returns all', () =>
{
    const catalogue = ActionCatalogue.FromBody(Body([Suspend, Resume, OperatorsMutate]), ConsoleKind.Platform)

    const matches = catalogue.Search('OPER').map(a => a.ActionId)
    assert.deepEqual(matches, ['platform.operators.mutate'])
    assert.equal(catalogue.Search('').length, 3)
})
