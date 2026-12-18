import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ActConfig, ActConfigError, ConsoleKind } from '../act-config.js'

const Source = '/cfg/act.json'

/** A fresh, fully valid config document for each test to clone and mutate. */
function Valid(): Record<string, unknown>
{
    return structuredClone({
        kms: {
            project: 'pragmatic-ops',
            location: 'europe-west3',
            keyRing: 'mvp-ops',
            cryptoKey: 'coordinator-assertion',
            cryptoKeyVersion: '1',
            serviceAccountKeyFile: 'C:/Users/me/.secrets/gcp-pragmatic-identity.json',
        },
        consoles: {
            platform: {
                kind: 'platform',
                baseUrl: 'https://admin.pragmatic-tech.ai',
                resource: 'pragmatic-platform-admin',
                issuer: 'https://login.pragmatic-tech.ai/realms/pragmatic-001',
                clientId: 'coordinator',
                consoleUrl: 'https://admin.pragmatic-tech.ai',
            },
        },
    })
}

function Refuses(mutate: (doc: Record<string, unknown>) => void, pathInMessage: string): void
{
    const doc = Valid()
    mutate(doc)
    assert.throws(
        () => ActConfig.Parse(doc, Source),
        (err: unknown) => err instanceof ActConfigError && err.message.includes(pathInMessage))
}

test('a valid config parses into a KmsSettings and a console profile map', () =>
{
    const config = ActConfig.Parse(Valid(), Source)

    assert.equal(config.Kms.Project, 'pragmatic-ops')
    assert.equal(config.Kms.ServiceAccountKeyFile, 'C:/Users/me/.secrets/gcp-pragmatic-identity.json')
    const platform = config.Consoles.get('platform')
    assert.notEqual(platform, undefined)
    assert.equal(platform?.Name, 'platform')
    assert.equal(platform?.Kind, ConsoleKind.Platform)
    assert.equal(platform?.BaseUrl, 'https://admin.pragmatic-tech.ai')
    assert.equal(platform?.Resource, 'pragmatic-platform-admin')
    assert.equal(platform?.Issuer, 'https://login.pragmatic-tech.ai/realms/pragmatic-001')
    assert.equal(platform?.ClientId, 'coordinator')
    assert.equal(platform?.ConsoleUrl, 'https://admin.pragmatic-tech.ai')
})

test('a loopback http issuer is allowed (so the test fakes work)', () =>
{
    const doc = Valid()
    ;(((doc.consoles as Record<string, Record<string, unknown>>).platform)).issuer = 'http://127.0.0.1:8080/realms/pragmatic-001'

    const config = ActConfig.Parse(doc, Source)

    assert.equal(config.Consoles.get('platform')?.Issuer, 'http://127.0.0.1:8080/realms/pragmatic-001')
})

test('an unknown top-level member is refused, naming it', () =>
{
    Refuses(doc => { doc.extra = 1 }, 'extra')
})

test('an unknown console member is refused, naming its path', () =>
{
    Refuses(doc => { ((doc.consoles as Record<string, Record<string, unknown>>).platform).surprise = 1 }, 'consoles.platform.surprise')
})

test('a missing member is refused, naming its path', () =>
{
    Refuses(doc => { delete ((doc.consoles as Record<string, Record<string, unknown>>).platform).resource }, 'consoles.platform.resource')
})

test('a kind outside the enum is refused, naming the path', () =>
{
    Refuses(doc => { ((doc.consoles as Record<string, Record<string, unknown>>).platform).kind = 'cabinet' }, 'consoles.platform.kind')
})

test('a non-https baseUrl is refused, naming the path', () =>
{
    Refuses(doc => { ((doc.consoles as Record<string, Record<string, unknown>>).platform).baseUrl = 'http://admin.example.com' }, 'consoles.platform.baseUrl')
})

test('a non-https issuer that is not loopback is refused, naming the path', () =>
{
    Refuses(doc => { ((doc.consoles as Record<string, Record<string, unknown>>).platform).issuer = 'http://login.example.com' }, 'consoles.platform.issuer')
})

test('a non-https consoleUrl is refused, naming the path', () =>
{
    Refuses(doc => { ((doc.consoles as Record<string, Record<string, unknown>>).platform).consoleUrl = 'http://admin.example.com' }, 'consoles.platform.consoleUrl')
})

test('a relative serviceAccountKeyFile is refused, naming the path', () =>
{
    Refuses(doc => { (doc.kms as Record<string, unknown>).serviceAccountKeyFile = '.secrets/key.json' }, 'kms.serviceAccountKeyFile')
})

test('a console may carry its own kms key, parsed into Kms', () =>
{
    const doc = Valid()
    ;((doc.consoles as Record<string, Record<string, unknown>>).platform).kms = {
        project: 'pragmatic-ops',
        location: 'europe-west3',
        keyRing: 'mvp-ops',
        cryptoKey: 'agentic-e2e-runner',
        cryptoKeyVersion: '1',
        serviceAccountKeyFile: 'C:/Users/me/.secrets/gcp-pragmatic-identity.json',
    }

    const config = ActConfig.Parse(doc, Source)

    const platform = config.Consoles.get('platform')
    assert.equal(platform?.Kms?.CryptoKey, 'agentic-e2e-runner')
    assert.equal(platform?.Kms?.KeyRing, 'mvp-ops')
})

test('a console without a kms block has an undefined Kms', () =>
{
    const config = ActConfig.Parse(Valid(), Source)

    assert.equal(config.Consoles.get('platform')?.Kms, undefined)
})

test('a relative serviceAccountKeyFile inside a per-profile kms is refused, naming the nested path', () =>
{
    Refuses(doc =>
    {
        ((doc.consoles as Record<string, Record<string, unknown>>).platform).kms = {
            project: 'pragmatic-ops',
            location: 'europe-west3',
            keyRing: 'mvp-ops',
            cryptoKey: 'agentic-e2e-runner',
            cryptoKeyVersion: '1',
            serviceAccountKeyFile: '.secrets/key.json',
        }
    }, 'consoles.platform.kms.serviceAccountKeyFile')
})

test('an unknown member inside a per-profile kms is refused, naming the nested path', () =>
{
    Refuses(doc =>
    {
        ((doc.consoles as Record<string, Record<string, unknown>>).platform).kms = {
            project: 'pragmatic-ops',
            location: 'europe-west3',
            keyRing: 'mvp-ops',
            cryptoKey: 'agentic-e2e-runner',
            cryptoKeyVersion: '1',
            serviceAccountKeyFile: 'C:/Users/me/.secrets/gcp-pragmatic-identity.json',
            surprise: 1,
        }
    }, 'consoles.platform.kms.surprise')
})

test('a console name not matching the slug pattern is refused, naming it', () =>
{
    Refuses(doc =>
    {
        const consoles = doc.consoles as Record<string, unknown>
        consoles['Bad Name'] = consoles.platform
        delete consoles.platform
    }, 'Bad Name')
})

test('DefaultPath returns the env override when set', () =>
{
    const env = { PRAGMATIC_ACT_CONFIG: 'X:/custom/act.json' }
    assert.equal(ActConfig.DefaultPath(env, 'C:/home'), 'X:/custom/act.json')
})

test('DefaultPath falls back to <home>/.pragmatic/act.json joined with the platform separator', () =>
{
    // Native join, so the path is valid on the Linux coordinator/CI target too — not win32-joined everywhere.
    assert.equal(ActConfig.DefaultPath({}, '/home/me'), join('/home/me', '.pragmatic', 'act.json'))
    assert.equal(ActConfig.DefaultPath({}, 'C:/home'), join('C:/home', '.pragmatic', 'act.json'))
})

test('Load reads and parses a config file from disk', async () =>
{
    const dir = mkdtempSync(join(tmpdir(), 'act-config-'))
    const file = join(dir, 'act.json')
    writeFileSync(file, JSON.stringify(Valid()))

    const config = await ActConfig.Load(file)

    assert.equal(config.Consoles.get('platform')?.Kind, ConsoleKind.Platform)
})
