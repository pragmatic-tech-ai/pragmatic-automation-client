/**
 * Canonical JSON: the UTF-8 bytes of a value serialised with every object's keys sorted (UTF-16 code-unit order),
 * recursively. Array order and scalar formatting are exactly what `JSON.stringify` produces, so two bodies that differ
 * only in key order freeze to identical bytes.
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
            const sorted: Record<string, unknown> = {}
            for (const key of Object.keys(source).sort())
            {
                sorted[key] = CanonicalJson.Sort(source[key])
            }
            return sorted
        }
        return value
    }
}
