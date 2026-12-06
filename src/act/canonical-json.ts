/**
 * Canonical JSON: the UTF-8 bytes of a value serialised with every object's keys inserted in `Array.prototype.sort`
 * order (UTF-16 code-unit order), recursively. Array order and scalar formatting are exactly what `JSON.stringify`
 * produces. Note the JS runtime still emits integer-like keys (such as "2" and "10") first, in ascending numeric order,
 * so the emitted order is not pure code-unit order for those keys. The invariant that matters is determinism:
 * semantically-equal values always produce byte-identical output, so a reordered re-send redeems.
 */
export class CanonicalJson
{
    /** The canonical UTF-8 bytes of an already-parsed JSON value. */
    public static Bytes(value: unknown): Uint8Array
    {
        return Buffer.from(JSON.stringify(CanonicalJson.Sort(value)))
    }

    private static Sort(value: unknown): unknown
    {
        if (Array.isArray(value))
        {
            return value.map(item => CanonicalJson.Sort(item))
        }
        if (value !== null && typeof value === 'object')
        {
            const source = value as Record<string, unknown>
            const sorted: Record<string, unknown> = Object.create(null)
            for (const key of Object.keys(source).sort())
            {
                sorted[key] = CanonicalJson.Sort(source[key])
            }
            return sorted
        }
        return value
    }
}
