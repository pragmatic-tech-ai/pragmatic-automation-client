import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { JWK } from 'jose'
import { SignerCache } from '../signer-cache.js'
import { KmsSettings } from '../kms-settings.js'
import type { IEcSigner } from '../../crypto/ec-signer.js'

function Settings(cryptoKey: string): KmsSettings
{
    return new KmsSettings('pragmatic-ops', 'europe-west3', 'mvp-ops', cryptoKey, '1', '/secrets/key.json')
}

function FakeSigner(kid: string): IEcSigner
{
    return { Kid: kid, PublicJwk: {} as JWK, Sign: async () => new Uint8Array() }
}

test('a signer is built once per key and reused for the same key', async () =>
{
    const built: string[] = []
    const cache = new SignerCache(async settings =>
    {
        built.push(settings.KeyName())
        return FakeSigner(settings.CryptoKey)
    })

    const first = await cache.For(Settings('coordinator-assertion'))
    const second = await cache.For(Settings('coordinator-assertion'))

    assert.equal(built.length, 1)
    assert.equal(first, second)
})

test('distinct keys get distinct signers', async () =>
{
    const built: string[] = []
    const cache = new SignerCache(async settings =>
    {
        built.push(settings.KeyName())
        return FakeSigner(settings.CryptoKey)
    })

    const coordinator = await cache.For(Settings('coordinator-assertion'))
    const e2e = await cache.For(Settings('agentic-e2e-runner'))

    assert.equal(built.length, 2)
    assert.notEqual(coordinator, e2e)
    assert.equal(coordinator.Kid, 'coordinator-assertion')
    assert.equal(e2e.Kid, 'agentic-e2e-runner')
})

test('concurrent requests for the same key share one build', async () =>
{
    let builds = 0
    const cache = new SignerCache(async settings =>
    {
        builds++
        await new Promise(resolve => setTimeout(resolve, 5))
        return FakeSigner(settings.CryptoKey)
    })

    const [first, second] = await Promise.all([
        cache.For(Settings('coordinator-assertion')),
        cache.For(Settings('coordinator-assertion')),
    ])

    assert.equal(builds, 1)
    assert.equal(first, second)
})

test('a build that fails is evicted, so the next request retries', async () =>
{
    let attempts = 0
    const cache = new SignerCache(async settings =>
    {
        attempts++
        if (attempts === 1)
        {
            throw new Error('kms unavailable')
        }
        return FakeSigner(settings.CryptoKey)
    })

    await assert.rejects(cache.For(Settings('coordinator-assertion')))
    const signer = await cache.For(Settings('coordinator-assertion'))

    assert.equal(attempts, 2)
    assert.equal(signer.Kid, 'coordinator-assertion')
})
