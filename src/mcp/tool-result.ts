import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'

/**
 * Builds the two `CallToolResult` shapes every MCP tool returns, so the tool handlers never assemble the protocol
 * envelope by hand. `Of` wraps a structured document as both pretty-printed text and `structuredContent`; `Error`
 * reports a failure as an `isError` result whose text is only the error's name and message — it never stringifies an
 * arbitrary thrown value (mirroring the leak-safe guard in `ActRunner.Search`), so a bearer or request body a non-Error
 * might carry can never surface in a tool error.
 */
export class ToolResult
{
    private static readonly TextType = 'text'
    private static readonly Separator = ': '
    private static readonly Indent = 2
    private static readonly FallbackError = 'Error: the action could not be completed'

    /** A success: the document as pretty JSON text and as machine-readable `structuredContent`. */
    public static Of(json: Record<string, unknown>): CallToolResult
    {
        const T = ToolResult
        return {
            content: [{ type: T.TextType, text: JSON.stringify(json, undefined, T.Indent) }],
            structuredContent: json,
        }
    }

    /** A failure: an `isError` result whose text is the error's name and message only — never a raw stringified value. */
    public static Error(err: unknown): CallToolResult
    {
        const T = ToolResult
        const text = err instanceof Error ? err.name + T.Separator + err.message : T.FallbackError
        return {
            isError: true,
            content: [{ type: T.TextType, text }],
        }
    }
}
