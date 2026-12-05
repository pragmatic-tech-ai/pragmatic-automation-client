import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeProtectedHeader, decodeJwt, importJWK, jwtVerify } from 'jose'
import { LocalEcSigner } from '../../crypto/local-ec-signer.js'
import { ClientAssertion } from '../client-assertion.js'

const ClientId = 'coordinator'
const Audience = 'https://login.pragmatic-tech.ai/realms/pragmatic-001'

test('LocalEcSigner exposes a public-only P-256 JWK and an RFC 7638 thumbprint kid', async () =>
{
    const signer = await LocalEcSigner.Create()

    assert.equal(signer.PublicJwk.kty, 'EC')
    assert.equal(signer.PublicJwk.crv, 'P-256')
    assert.equal(signer.PublicJwk.d, undefined)
    assert.equal(typeof signer.PublicJwk.x, 'string')
    assert.equal(typeof signer.PublicJwk.y, 'string')
    assert.equal(signer.PublicJwk.kid, signer.Kid)
    assert.ok(signer.Kid.length > 0)
})

test('ClientAssertion.Mint produces an ES256 JWS that verifies under the signer public key', async () =>
{
    const signer = await LocalEcSigner.Create()
    const now = () => new Date('2026-12-05T12:00:00Z')

    const assertion = await ClientAssertion.Mint(signer, ClientId, Audience, now)

    const key = await importJWK(signer.PublicJwk, 'ES256')
    const { payload } = await jwtVerify(assertion, key, { currentDate: now() })
    const header = decodeProtectedHeader(assertion)
    assert.equal(header.alg, 'ES256')
    assert.equal(header.kid, signer.Kid)
    assert.equal(header.typ, 'JWT')
    assert.equal(payload.iss, ClientId)
    assert.equal(payload.sub, ClientId)
    assert.equal(payload.aud, Audience)
    assert.equal((payload.exp as number) - (payload.iat as number), 60)
})

test('ClientAssertion.Mint uses the supplied jti when given', async () =>
{
    const signer = await LocalEcSigner.Create()
    const now = () => new Date('2026-12-05T12:00:00Z')

    const assertion = await ClientAssertion.Mint(signer, ClientId, Audience, now, 'fixed-jti')

    assert.equal(decodeJwt(assertion).jti, 'fixed-jti')
})

test('ClientAssertion.Mint mints a distinct jti on each exchange', async () =>
{
    const signer = await LocalEcSigner.Create()
    const now = () => new Date('2026-12-05T12:00:00Z')

    const first = decodeJwt(await ClientAssertion.Mint(signer, ClientId, Audience, now))
    const second = decodeJwt(await ClientAssertion.Mint(signer, ClientId, Audience, now))

    assert.equal(typeof first.jti, 'string')
    assert.notEqual(first.jti, second.jti)
})
