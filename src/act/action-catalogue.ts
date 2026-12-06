import type { ConsoleKind } from './act-config.js'

/** The automation level scale, lowest to highest. Mirrors the server's ceiling/level values on the wire. */
export enum AutomationLevel
{
    None = 'none',
    Supervised = 'supervised',
    Autonomous = 'autonomous',
}

/**
 * One catalogued action as the console reports it: the stable id `<console>.<area>.<verb>`, its HTTP method and route
 * pattern, the reviewed `Ceiling`, and the `Level` the server computed for the calling principal (ceiling ∧ setting ∧
 * kill switch). `Area` and `Verb` are split from the id for search and suggestions.
 */
export class CatalogueAction
{
    private static readonly IdSeparator = '.'

    public readonly Area: string
    public readonly Verb: string

    public constructor(
        public readonly ActionId: string,
        public readonly Method: string,
        public readonly Pattern: string,
        public readonly Ceiling: AutomationLevel,
        public readonly Level: AutomationLevel)
    {
        const parts = ActionId.split(CatalogueAction.IdSeparator)
        this.Area = parts.length > 1 ? parts[1] : ''
        this.Verb = parts.length > 2 ? parts.slice(2).join(CatalogueAction.IdSeparator) : ''
        Object.freeze(this)
    }
}

/**
 * The action catalogue of one console, built from its own `GET /api/automation/actions` answer — the single source of
 * truth, so the client can never drift from the server. A malformed body, or an entry whose id prefix is not this
 * console's kind, is refused.
 */
export class ActionCatalogue
{
    private static readonly ActionsField = 'actions'
    private static readonly ActionField = 'action'
    private static readonly MethodField = 'method'
    private static readonly PatternField = 'pattern'
    private static readonly CeilingField = 'ceiling'
    private static readonly LevelField = 'level'
    private static readonly IdSeparator = '.'
    private static readonly Malformed = 'ActionCatalogue: the console returned a malformed actions document'
    private static readonly BadLevel = 'ActionCatalogue: an action carried an unknown level: '
    private static readonly WrongPrefix = 'ActionCatalogue: an action id does not belong to this console: '

    private readonly byId: ReadonlyMap<string, CatalogueAction>

    private constructor(private readonly actions: readonly CatalogueAction[])
    {
        this.byId = new Map(actions.map(a => [a.ActionId, a]))
    }

    /** Build the catalogue from a console's actions document, checking every entry belongs to `kind`. */
    public static FromBody(body: unknown, kind: ConsoleKind): ActionCatalogue
    {
        const C = ActionCatalogue
        const fields = body !== null && typeof body === 'object' ? body as Record<string, unknown> : {}
        const raw = fields[C.ActionsField]
        if (!Array.isArray(raw))
        {
            throw new Error(C.Malformed)
        }
        return new ActionCatalogue(raw.map(entry => C.ParseEntry(entry, kind)))
    }

    private static ParseEntry(entry: unknown, kind: ConsoleKind): CatalogueAction
    {
        const C = ActionCatalogue
        const fields = entry !== null && typeof entry === 'object' ? entry as Record<string, unknown> : undefined
        if (fields === undefined)
        {
            throw new Error(C.Malformed)
        }
        const id = C.Str(fields[C.ActionField])
        const method = C.Str(fields[C.MethodField])
        const pattern = C.Str(fields[C.PatternField])
        if (id === undefined || method === undefined || pattern === undefined)
        {
            throw new Error(C.Malformed)
        }
        if (id.split(C.IdSeparator)[0] !== kind)
        {
            throw new Error(C.WrongPrefix + id)
        }
        return new CatalogueAction(id, method, pattern, C.Level(fields[C.CeilingField]), C.Level(fields[C.LevelField]))
    }

    private static Level(value: unknown): AutomationLevel
    {
        const C = ActionCatalogue
        if ((Object.values(AutomationLevel) as string[]).includes(value as string))
        {
            return value as AutomationLevel
        }
        throw new Error(C.BadLevel + String(value))
    }

    private static Str(value: unknown): string | undefined
    {
        return typeof value === 'string' && value.length > 0 ? value : undefined
    }

    /** The action with this exact id, or undefined. */
    public Find(actionId: string): CatalogueAction | undefined
    {
        return this.byId.get(actionId)
    }

    /** Case-insensitive substring match over the action id; an empty query returns every action. */
    public Search(query: string): readonly CatalogueAction[]
    {
        const needle = query.toLowerCase()
        if (needle.length === 0)
        {
            return this.actions
        }
        return this.actions.filter(a => a.ActionId.toLowerCase().includes(needle))
    }

    /** Every action, in the order the console reported them. */
    public All(): readonly CatalogueAction[]
    {
        return this.actions
    }
}
