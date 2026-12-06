import type { CatalogueAction } from './action-catalogue.js'
import { ActUsageError } from './act-usage-error.js'
import { CanonicalJson } from './canonical-json.js'

/**
 * A concrete request built once from a catalogue action: its method, its path with every `:name` segment filled and
 * percent-encoded, and its body frozen to bytes. The body is parsed as JSON then re-serialised exactly once, so a
 * queued request and its later redeem send byte-identical content — the server's digest matches and the approval is
 * not wasted. A missing, extra or empty param, or a body that is not JSON, is an `ActUsageError` (and the JSON error
 * never echoes the body, which may carry a Sensitive value).
 */
export class ActionRequest
{
    private static readonly ParamPrefix = ':'
    private static readonly PathSeparator = '/'
    private static readonly MissingParam = 'ActionRequest: missing path param: '
    private static readonly ExtraParam = 'ActionRequest: unknown param: '
    private static readonly EmptyParam = 'ActionRequest: empty path param: '
    private static readonly BadJson = 'ActionRequest: the request body is not valid JSON'
    private static readonly BadBodyShape = 'ActionRequest: the request body must be a JSON object or array'

    private constructor(
        public readonly Method: string,
        public readonly Path: string,
        public readonly Body: Uint8Array | undefined)
    {
        Object.freeze(this)
    }

    /** Build the request for `action`, filling `params` into the pattern and freezing `body` to canonical JSON bytes. */
    public static Build(action: CatalogueAction, params: ReadonlyMap<string, string>, body: Uint8Array | undefined): ActionRequest
    {
        const path = ActionRequest.FillPath(action, params)
        return new ActionRequest(action.Method, path, ActionRequest.Freeze(body))
    }

    /** As `Build`, but over an already-parsed JSON value (an object or array) rather than bytes. */
    public static FromValue(action: CatalogueAction, params: ReadonlyMap<string, string>, body: unknown | undefined): ActionRequest
    {
        const path = ActionRequest.FillPath(action, params)
        return new ActionRequest(action.Method, path, ActionRequest.FreezeValue(body))
    }

    private static FillPath(action: CatalogueAction, params: ReadonlyMap<string, string>): string
    {
        const R = ActionRequest
        const used = new Set<string>()
        const path = action.Pattern.split(R.PathSeparator).map(segment => R.FillSegment(segment, params, used)).join(R.PathSeparator)
        for (const name of params.keys())
        {
            if (!used.has(name))
            {
                throw new ActUsageError(R.ExtraParam + name)
            }
        }
        return path
    }

    private static FillSegment(segment: string, params: ReadonlyMap<string, string>, used: Set<string>): string
    {
        const R = ActionRequest
        if (!segment.startsWith(R.ParamPrefix))
        {
            return segment
        }
        const name = segment.slice(R.ParamPrefix.length)
        const value = params.get(name)
        if (value === undefined)
        {
            throw new ActUsageError(R.MissingParam + name)
        }
        if (value.length === 0)
        {
            throw new ActUsageError(R.EmptyParam + name)
        }
        used.add(name)
        return encodeURIComponent(value)
    }

    private static Freeze(body: Uint8Array | undefined): Uint8Array | undefined
    {
        const R = ActionRequest
        if (body === undefined)
        {
            return undefined
        }
        let parsed: unknown
        try
        {
            parsed = JSON.parse(Buffer.from(body).toString('utf8'))
        }
        catch
        {
            throw new ActUsageError(R.BadJson)
        }
        return CanonicalJson.Bytes(parsed)
    }

    private static FreezeValue(body: unknown): Uint8Array | undefined
    {
        if (body === undefined)
        {
            return undefined
        }
        if (body === null || typeof body !== 'object')
        {
            throw new ActUsageError(ActionRequest.BadBodyShape)
        }
        return CanonicalJson.Bytes(body)
    }
}
