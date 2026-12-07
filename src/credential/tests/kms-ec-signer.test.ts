import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createECDH, createHash, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { exportJWK, importJWK, jwtVerify } from 'jose'
import { KmsSettings } from '../kms-settings.js'
import { KmsEcSigner, type IGcpAuthClient } from '../kms-ec-signer.js'
import { ClientAssertion } from '../client-assertion.js'

const ClientId = 'coordinator'
const Audience = 'https://login.pragmatic-tech.ai/realms/pragmatic-001'
const Order = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n

/** Raw P-256 ECDSA over a pre-computed digest (what real Cloud KMS does, and Node's high-level API cannot). */
class RawEcdsa
{
    public static Sign(digest: Buffer, privateScalarHex: string): Buffer
    {
        const d = BigInt('0x' + privateScalarHex)
        const z = BigInt('0x' + digest.toString('hex')) % Order
        for (;;)
        {
            const k = BigInt('0x' + randomBytes(32).toString('hex'))
            if (k <= 0n || k >= Order)
            {
                continue
            }
            let x: bigint
            try
            {
                const ecdh = createECDH('prime256v1')
                ecdh.setPrivateKey(Buffer.from(k.toString(16).padStart(64, '0'), 'hex'))
                const pub = ecdh.getPublicKey()
                x = BigInt('0x' + pub.subarray(1, 33).toString('hex'))
            }
            catch
            {
                continue
            }
            const r = x % Order
            if (r === 0n)
            {
                continue
            }
            const kInv = RawEcdsa.ModPow(k, Order - 2n, Order)
            let s = (kInv * (z + r * d)) % Order
            if (s === 0n)
            {
                continue
            }
            if (s > Order / 2n)
            {
                s = Order - s
            }
            return RawEcdsa.Der(r, s)
        }
    }

    private static ModPow(base: bigint, exp: bigint, mod: bigint): bigint
    {
        let result = 1n
        let b = base % mod
        let e = exp
        while (e > 0n)
        {
            if ((e & 1n) === 1n)
            {
                result = (result * b) % mod
            }
            e >>= 1n
            b = (b * b) % mod
        }
        return result
    }

    private static Der(r: bigint, s: bigint): Buffer
    {
        const rb = RawEcdsa.Integer(r)
        const sb = RawEcdsa.Integer(s)
        return Buffer.concat([Buffer.from([0x30, rb.length + sb.length]), rb, sb])
    }

    private static Integer(value: bigint): Buffer
    {
        let hex = value.toString(16)
        if (hex.length % 2 === 1)
        {
            hex = '0' + hex
        }
        let bytes = Buffer.from(hex, 'hex')
        if ((bytes[0] & 0x80) !== 0)
        {
            bytes = Buffer.concat([Buffer.from([0x00]), bytes])
        }
        return Buffer.concat([Buffer.from([0x02, bytes.length]), bytes])
    }
}

/** A hermetic Cloud KMS: serves the EC public key (PEM) once-countable, and raw-signs a posted SHA-256 digest. */
class FakeKms
{
    public PublicKeyCalls = 0
    public LastSignUrl: string | undefined
    public LastSignBody: { digest?: { sha256?: unknown } } | undefined

    private readonly server: Server
    private readonly pem: string
    private readonly privateScalarHex: string

    private constructor(server: Server, pem: string, privateScalarHex: string)
    {
        this.server = server
        this.pem = pem
        this.privateScalarHex = privateScalarHex
    }

    public static async Start(settings: KmsSettings): Promise<FakeKms>
    {
        const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' })
        const pem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()
        const scalarHex = await FakeKms.ScalarOf(pair.privateKey)
        const signPath = '/v1/' + settings.KeyName() + ':asymmetricSign'
        const publicKeyPath = '/v1/' + settings.KeyName() + '/publicKey'
        let fake: FakeKms
        const server = createServer((req, res) =>
        {
            const chunks: Buffer[] = []
            req.on('data', chunk => chunks.push(chunk as Buffer))
            req.on('end', () =>
            {
                if (req.method === 'GET' && req.url === publicKeyPath)
                {
                    fake.PublicKeyCalls += 1
                    res.setHeader('content-type', 'application/json')
                    res.end(JSON.stringify({ pem: fake.pem, algorithm: 'EC_SIGN_P256_SHA256' }))
                    return
                }
                if (req.method === 'POST' && req.url === signPath)
                {
                    const body = JSON.parse(Buffer.concat(chunks).toString())
                    fake.LastSignUrl = req.url
                    fake.LastSignBody = body
                    const digest = Buffer.from(body.digest.sha256, 'base64')
                    const der = RawEcdsa.Sign(digest, fake.privateScalarHex)
                    res.setHeader('content-type', 'application/json')
                    res.end(JSON.stringify({ signature: der.toString('base64') }))
                    return
                }
                res.statusCode = 404
                res.end()
            })
        })
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
        fake = new FakeKms(server, pem, scalarHex)
        return fake
    }

    public Endpoint(): string
    {
        const port = (this.server.address() as AddressInfo).port
        return 'http://127.0.0.1:' + port
    }

    /** An IGcpAuthClient that routes to this fake over plain fetch — no Google auth, no SA key read. */
    public AuthClient(): IGcpAuthClient
    {
        return {
            async request(options)
            {
                const response = await fetch(options.url, {
                    method: options.method,
                    headers: options.data === undefined ? undefined : { 'content-type': 'application/json' },
                    body: options.data === undefined ? undefined : JSON.stringify(options.data),
                })
                return { data: await response.json() }
            },
        }
    }

    public async Stop(): Promise<void>
    {
        await new Promise<void>(resolve => this.server.close(() => resolve()))
    }

    private static async ScalarOf(privateKey: KeyObject): Promise<string>
    {
        const jwk = await exportJWK(privateKey)
        return Buffer.from(jwk.d as string, 'base64url').toString('hex')
    }

    /** The coordinator KMS key settings the tests drive against (SA key file path is unused — the fake injects auth). */
    public static Settings(): KmsSettings
    {
        return new KmsSettings('pragmatic-ops', 'europe-west3', 'mvp-ops', 'coordinator-assertion', '1', '/unused/sa-key.json')
    }
}

test('KmsSettings.KeyName builds the full cryptoKeyVersion resource name', () =>
{
    assert.equal(
        FakeKms.Settings().KeyName(),
        'projects/pragmatic-ops/locations/europe-west3/keyRings/mvp-ops/cryptoKeys/coordinator-assertion/cryptoKeyVersions/1')
})

test('an assertion signed through KmsEcSigner verifies under the key the fake KMS exposes', async () =>
{
    const settings = FakeKms.Settings()
    const kms = await FakeKms.Start(settings)
    try
    {
        const signer = await KmsEcSigner.Create(settings, { authClient: kms.AuthClient(), endpoint: kms.Endpoint() })
        const now = () => new Date('2026-12-05T12:00:00Z')

        const assertion = await ClientAssertion.Mint(signer, ClientId, Audience, now)

        const key = await importJWK(signer.PublicJwk, 'ES256')
        const { payload } = await jwtVerify(assertion, key, { currentDate: now() })
        assert.equal(payload.iss, ClientId)
    }
    finally
    {
        await kms.Stop()
    }
})

test('KmsEcSigner.Sign posts the SHA-256 digest to the full key name at :asymmetricSign', async () =>
{
    const settings = FakeKms.Settings()
    const kms = await FakeKms.Start(settings)
    try
    {
        const signer = await KmsEcSigner.Create(settings, { authClient: kms.AuthClient(), endpoint: kms.Endpoint() })
        await ClientAssertion.Mint(signer, ClientId, Audience, () => new Date('2026-12-05T12:00:00Z'))

        assert.ok(kms.LastSignUrl?.includes(settings.KeyName()))
        assert.ok(kms.LastSignUrl?.endsWith(':asymmetricSign'))
        const sha256 = kms.LastSignBody?.digest?.sha256
        assert.equal(typeof sha256, 'string')
        assert.equal(Buffer.from(sha256 as string, 'base64').length, 32)
    }
    finally
    {
        await kms.Stop()
    }
})

test('KmsEcSigner fetches the public key once and caches it across mints', async () =>
{
    const settings = FakeKms.Settings()
    const kms = await FakeKms.Start(settings)
    try
    {
        const signer = await KmsEcSigner.Create(settings, { authClient: kms.AuthClient(), endpoint: kms.Endpoint() })
        const now = () => new Date('2026-12-05T12:00:00Z')
        await ClientAssertion.Mint(signer, ClientId, Audience, now)
        await ClientAssertion.Mint(signer, ClientId, Audience, now)

        assert.equal(kms.PublicKeyCalls, 1)
    }
    finally
    {
        await kms.Stop()
    }
})

test('the key-file client bills KMS quota to the key project, not the service account home project', () =>
{
    const dir = mkdtempSync(join(tmpdir(), 'kms-quota-'))
    try
    {
        const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
        const keyFile = join(dir, 'sa.json')
        writeFileSync(keyFile, JSON.stringify({ client_email: 'claude-admin@pragmatic-identity.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }))
        const settings = new KmsSettings('pragmatic-ops', 'europe-west3', 'mvp-ops', 'coordinator-assertion', '1', keyFile)
        const client = KmsEcSigner.AuthClientFromKeyFile(settings)
        assert.equal(client.quotaProjectId, 'pragmatic-ops')
        assert.equal(client.email, 'claude-admin@pragmatic-identity.iam.gserviceaccount.com')
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true })
    }
})
