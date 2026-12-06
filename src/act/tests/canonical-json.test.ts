import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CanonicalJson } from '../canonical-json.js'

const Sorted = '{"a":{"c":3,"d":2},"b":1}'

test('reordered objects freeze to identical sorted bytes', () =>
{
    const first = CanonicalJson.Bytes(JSON.parse('{"b":1,"a":{"d":2,"c":3}}'))
    const second = CanonicalJson.Bytes(JSON.parse('{"a":{"c":3,"d":2},"b":1}'))

    assert.deepEqual(Buffer.from(first), Buffer.from(second))
    assert.deepEqual(Buffer.from(first), Buffer.from(Sorted, 'utf8'))
})

test('arrays keep their order and objects inside them are sorted', () =>
{
    const bytes = CanonicalJson.Bytes(JSON.parse('{"x":[3,1,{"z":1,"y":2}],"w":null}'))

    assert.equal(Buffer.from(bytes).toString('utf8'), '{"w":null,"x":[3,1,{"y":2,"z":1}]}')
})
