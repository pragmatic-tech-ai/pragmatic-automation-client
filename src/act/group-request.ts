import type { ActionCatalogue, CatalogueAction } from './action-catalogue.js'
import { ActionRequest } from './action-request.js'
import { ActUsageError } from './act-usage-error.js'

/** One action a caller wants in a group: the catalogue action id, its path params, and the (object/array) body value. */
export interface GroupItemInput
{
    Action: string
    Params: ReadonlyMap<string, string>
    Body: unknown
}

/** The frozen, ordered group ready to POST: the serialised `{ items: [{ method, path, body? }] }` bytes and the
 *  catalogue actions each item resolved to (so the caller can enforce the local None short-circuit before any call). */
export class GroupRequest
{
    private static readonly ItemsField = 'items'
    private static readonly MethodField = 'method'
    private static readonly PathField = 'path'
    private static readonly BodyField = 'body'
    private static readonly Unknown = 'GroupRequest: unknown action '
    private static readonly IdSeparator = '.'
    private static readonly DidYouMean = '. Did you mean: '
    private static readonly NoMatches = '. Run the actions command to list the catalogue.'
    private static readonly MaxSuggestions = 5

    private constructor(
        public readonly Bytes: Uint8Array,
        public readonly Actions: readonly CatalogueAction[])
    {
        Object.freeze(this)
    }

    /**
     * Resolve and freeze an ordered group against `catalogue`: each item's action id becomes a method and a path (the
     * params filled and percent-encoded by `ActionRequest`, which also validates that the body is a JSON object or
     * array), and the body value is carried verbatim for the server to freeze canonically. An unknown action id is an
     * `ActUsageError` before any call; order is preserved exactly as given.
     */
    public static Build(catalogue: ActionCatalogue, items: readonly GroupItemInput[]): GroupRequest
    {
        const G = GroupRequest
        const actions: CatalogueAction[] = []
        const lines: Record<string, unknown>[] = []
        for (const item of items)
        {
            const action = catalogue.Find(item.Action)
            if (action === undefined)
            {
                throw new ActUsageError(G.UnknownMessage(item.Action, catalogue))
            }
            // Reuse the single-invoke request builder for path filling and body validation; keep the raw body value.
            const request = ActionRequest.FromValue(action, item.Params, item.Body)
            const line: Record<string, unknown> = { [G.MethodField]: request.Method, [G.PathField]: request.Path }
            if (item.Body !== undefined)
            {
                line[G.BodyField] = item.Body
            }
            actions.push(action)
            lines.push(line)
        }
        const bytes = Buffer.from(JSON.stringify({ [G.ItemsField]: lines }))
        return new GroupRequest(bytes, actions)
    }

    private static UnknownMessage(actionId: string, catalogue: ActionCatalogue): string
    {
        const G = GroupRequest
        const area = actionId.split(G.IdSeparator)[1] ?? ''
        const matches = catalogue.Search(area).map(a => a.ActionId).slice(0, G.MaxSuggestions)
        const tail = matches.length > 0 ? G.DidYouMean + matches.join(', ') : G.NoMatches
        return G.Unknown + actionId + tail
    }
}
