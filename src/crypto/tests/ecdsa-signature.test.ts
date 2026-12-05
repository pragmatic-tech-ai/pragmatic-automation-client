import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { jwtVerify } from 'jose'
import { EcdsaSignature } from '../ecdsa-signature.js'

const CoordinateBytes = 32

/** Test support: base64url, DER integer-length inspection, and finding a real signature of a wanted DER shape. */
class DerProbe
{
    public static Base64Url(bytes: Uint8Array | string): string
    {
        return Buffer.from(bytes as Uint8Array).toString('base64url')
    }

    /** The minimal byte length of the ASN.1 INTEGER r and s inside a DER ECDSA signature (r first, then s). */
    public static IntegerLengths(der: Uint8Array): { r: number; s: number }
    {
        // SEQUENCE: 0x30, len, then INTEGER(r), INTEGER(s). The signature is small, so every length is short-form.
        assert.equal(der[0], 0x30)
        let offset = 2
        assert.equal(der[offset], 0x02)
        const rLen = der[offset + 1]
        offset += 2 + rLen
        assert.equal(der[offset], 0x02)
        const sLen = der[offset + 1]
        return { r: rLen, s: sLen }
    }

    /** A real P-256 signature whose DER integer lengths satisfy `want`, found by signing fresh inputs until one matches. */
    public static SignatureWhere(privateKey: KeyObject, want: (lengths: { r: number; s: number }) => boolean): { signingInput: string; der: Buffer }
    {
        for (let attempt = 0; attempt < 20000; attempt++)
        {
            const header = DerProbe.Base64Url(JSON.stringify({ alg: 'ES256' }))
            const payload = DerProbe.Base64Url(JSON.stringify({ sub: 'test', n: attempt }))
            const signingInput = header + '.' + payload
            const der = sign('sha256', Buffer.from(signingInput), { key: privateKey, dsaEncoding: 'der' })
            if (want(DerProbe.IntegerLengths(der)))
            {
                return { signingInput, der }
            }
        }
        throw new Error('no signature matched the requested DER shape')
    }
}

test('RawFromDer yields a 64-byte r||s that verifies as ES256 when r has its high bit set (33-byte DER integer)', async () =>
{
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const { signingInput, der } = DerProbe.SignatureWhere(privateKey, lengths => lengths.r === 33)

    const raw = EcdsaSignature.RawFromDer(der, CoordinateBytes)

    assert.equal(raw.length, 64)
    const jws = signingInput + '.' + DerProbe.Base64Url(raw)
    const { payload } = await jwtVerify(jws, publicKey, { algorithms: ['ES256'] })
    assert.equal(payload.sub, 'test')
})

test('RawFromDer left-zero-pads a short integer and still verifies as ES256 when s is under 32 bytes', async () =>
{
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const { signingInput, der } = DerProbe.SignatureWhere(privateKey, lengths => lengths.s < 32)

    const raw = EcdsaSignature.RawFromDer(der, CoordinateBytes)

    assert.equal(raw.length, 64)
    const jws = signingInput + '.' + DerProbe.Base64Url(raw)
    const { payload } = await jwtVerify(jws, publicKey, { algorithms: ['ES256'] })
    assert.equal(payload.sub, 'test')
})

test('RawFromDer throws on a non-SEQUENCE header', () =>
{
    assert.throws(() => EcdsaSignature.RawFromDer(Uint8Array.from([0x02, 0x01, 0x00]), CoordinateBytes))
})

test('RawFromDer throws on a truncated signature', () =>
{
    // SEQUENCE claims an INTEGER of 32 bytes but the buffer ends early.
    assert.throws(() => EcdsaSignature.RawFromDer(Uint8Array.from([0x30, 0x22, 0x02, 0x20, 0x01]), CoordinateBytes))
})

test('RawFromDer throws when an integer is longer than the coordinate size', () =>
{
    // An r integer of 33 bytes of all-0x01 (no sign pad to strip) does not fit 32 coordinate bytes.
    const r = new Uint8Array(33).fill(0x01)
    const der = Uint8Array.from([0x30, 0x25, 0x02, 0x21, ...r, 0x02, 0x01, 0x01])
    assert.throws(() => EcdsaSignature.RawFromDer(der, CoordinateBytes))
})
