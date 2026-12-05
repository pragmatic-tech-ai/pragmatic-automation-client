/**
 * Converts an ASN.1 DER ECDSA signature — `SEQUENCE { INTEGER r, INTEGER s }`, as GCP Cloud KMS `asymmetricSign`
 * returns — into the raw `r || s` fixed-width form ES256 (JWS / RFC 7515) requires. Each integer's sign-pad `0x00` is
 * stripped and the value left-zero-padded to exactly the coordinate size (32 bytes for P-256), so a value with its
 * high bit set or one shorter than the coordinate size both land as a correct 32-byte big-endian coordinate. Malformed
 * DER, or an integer too large for the coordinate size, throws.
 */
export class EcdsaSignature
{
    private static readonly SequenceTag = 0x30
    private static readonly IntegerTag = 0x02
    private static readonly SignPad = 0x00
    private static readonly NotSequence = 'EcdsaSignature: DER is not a SEQUENCE'
    private static readonly TruncatedSequence = 'EcdsaSignature: DER SEQUENCE length overruns the buffer'
    private static readonly NotInteger = 'EcdsaSignature: expected an ASN.1 INTEGER'
    private static readonly TruncatedInteger = 'EcdsaSignature: INTEGER length overruns the buffer'
    private static readonly TrailingBytes = 'EcdsaSignature: unexpected trailing bytes after the second INTEGER'
    private static readonly IntegerTooLong = 'EcdsaSignature: INTEGER does not fit the coordinate size'

    /**
     * The raw `r || s` (two `coordinateBytes`-wide big-endian integers) of the DER ECDSA signature `der`. Lengths are
     * read short-form only, which is all a P-256 signature (SEQUENCE ≤ ~70 bytes, the only thing KMS
     * EC_SIGN_P256_SHA256 returns) ever uses; a larger curve would need a multi-byte length guard added here.
     */
    public static RawFromDer(der: Uint8Array, coordinateBytes: number): Uint8Array
    {
        const E = EcdsaSignature
        if (der.length < 2 || der[0] !== E.SequenceTag)
        {
            throw new Error(E.NotSequence)
        }
        const contentLength = der[1]
        if (2 + contentLength !== der.length)
        {
            throw new Error(E.TruncatedSequence)
        }
        const afterR = E.ReadInteger(der, 2)
        const afterS = E.ReadInteger(der, afterR.Next)
        if (afterS.Next !== der.length)
        {
            throw new Error(E.TrailingBytes)
        }
        const raw = new Uint8Array(coordinateBytes * 2)
        raw.set(E.Coordinate(afterR.Value, coordinateBytes), 0)
        raw.set(E.Coordinate(afterS.Value, coordinateBytes), coordinateBytes)
        return raw
    }

    /** The INTEGER at `offset`: its raw value bytes and the offset just past it. */
    private static ReadInteger(der: Uint8Array, offset: number): { Value: Uint8Array; Next: number }
    {
        const E = EcdsaSignature
        if (offset + 2 > der.length || der[offset] !== E.IntegerTag)
        {
            throw new Error(E.NotInteger)
        }
        const length = der[offset + 1]
        const start = offset + 2
        const end = start + length
        if (length < 1 || end > der.length)
        {
            throw new Error(E.TruncatedInteger)
        }
        return { Value: der.subarray(start, end), Next: end }
    }

    /** One raw coordinate: `value` with its ASN.1 sign pad stripped, left-zero-padded to `coordinateBytes`. */
    private static Coordinate(value: Uint8Array, coordinateBytes: number): Uint8Array
    {
        const E = EcdsaSignature
        let begin = 0
        // Strip the leading sign-pad 0x00 DER adds to keep a value with its high bit set positive (and any leading
        // zeros a minimally-encoded short value happens to carry), never the last byte (a genuine zero value).
        while (begin < value.length - 1 && value[begin] === E.SignPad)
        {
            begin += 1
        }
        const magnitude = value.subarray(begin)
        if (magnitude.length > coordinateBytes)
        {
            throw new Error(E.IntegerTooLong)
        }
        const coordinate = new Uint8Array(coordinateBytes)
        coordinate.set(magnitude, coordinateBytes - magnitude.length)
        return coordinate
    }
}
