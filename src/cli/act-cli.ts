import { parseArgs } from 'node:util'
import { ActConfig, ActConfigError } from '../act/act-config.js'
import { ActUsageError } from '../act/act-usage-error.js'
import { ConsoleAuthError } from '../console/console-client.js'
import type { ActRunner, ApprovalListing, InvokeOptions } from '../act/act-runner.js'
import { ApprovalStates, type ApprovalState } from '../act/approval-watcher.js'
import { ActOutcome, OutcomeKind } from '../act/act-outcome.js'
import { GroupOutcomeKind } from '../act/group-outcome.js'
import type { GroupItemInput } from '../act/group-request.js'
import { ExitCode } from './exit-code.js'

/** The side effects the CLI needs, injected so the core stays pure and the tests capture output in memory. */
export interface ActCliIo
{
    Stdout(text: string): void
    Stderr(text: string): void
    ReadStdin(): Promise<Uint8Array>
    ReadFile(path: string): Promise<Uint8Array>
}

/**
 * The `pragmatic-act` CLI: a thin face over `ActRunner`. It parses argv with `node:util` parseArgs (no framework),
 * resolves the config, forms the action id `<kind>.<area>.<verb>`, runs the one core, and prints exactly one JSON
 * document — the `ActOutcome` (or the catalogue / approval view / own-approvals listing) — with a stable exit code. A
 * queued outcome also carries `approve`, the console link the owner opens (shown, never fetched). Bodies come only from a
 * file or stdin (there is deliberately no `--body` flag, because a body may carry a Sensitive value). The service
 * token, the body and the approval preview never reach stdout, stderr or an error message.
 */
export class ActCli
{
    private static readonly ProgramName = 'pragmatic-act'
    private static readonly IdSeparator = '.'
    private static readonly ParamSeparator = '='
    private static readonly StdinMarker = '-'
    private static readonly ActionsKeyword = 'actions'
    private static readonly ApprovalKeyword = 'approval'
    private static readonly ApprovalsKeyword = 'approvals'
    private static readonly TenantsKeyword = 'tenants'
    private static readonly HivesKeyword = 'hives'
    private static readonly GroupKeyword = 'group'
    /** `<console> tenants|hives` is exactly two positionals; with a verb after it, `tenants` is an action area (tenants resume). */
    private static readonly ListResourceArity = 2
    private static readonly QueueKeyword = 'queue'
    private static readonly RedeemKeyword = 'redeem'
    private static readonly StatusKeyword = 'status'
    private static readonly TenantsPath = '/api/tenants'
    private static readonly HivesPath = '/api/hives'
    private static readonly TenantsField = 'tenants'
    private static readonly HivesField = 'hives'
    private static readonly SpecItemsField = 'items'
    private static readonly SpecActionField = 'action'
    private static readonly SpecParamsField = 'params'
    private static readonly SpecBodyField = 'body'
    private static readonly AllActions = ''
    private static readonly NoApprovalId = ''
    private static readonly StatusOption = 'status'
    private static readonly ApprovalsField = 'approvals'
    private static readonly ErrorsField = 'errors'
    private static readonly ErrorField = 'error'
    private static readonly StatusNotHere = 'ActCli: --status applies only to the approvals command'
    private static readonly ApprovalsExtra = 'ActCli: the approvals command takes no further arguments (filter with --status <s>)'
    private static readonly ParamOption = 'param'
    private static readonly BodyFileOption = 'body-file'
    private static readonly WaitOption = 'wait'
    private static readonly TimeoutOption = 'timeout'
    private static readonly ApprovalOption = 'approval'
    private static readonly ConfigOption = 'config'
    private static readonly HelpOption = 'help'
    private static readonly ParamFlag = '--param'
    private static readonly BodyFileFlag = '--body-file'
    private static readonly ApprovalFlag = '--approval'
    private static readonly ConfigFlag = '--config'
    private static readonly ConsoleField = 'console'
    private static readonly ActionsField = 'actions'
    private static readonly ActionField = 'action'
    private static readonly MethodField = 'method'
    private static readonly PatternField = 'pattern'
    private static readonly CeilingField = 'ceiling'
    private static readonly LevelField = 'level'
    private static readonly NextField = 'next'
    private static readonly ApproveField = 'approve'
    private static readonly NoteField = 'note'
    private static readonly StdinNote = 'pipe the same body to stdin'
    private static readonly MsPerSecond = 1000
    private static readonly Indent = 2
    private static readonly Newline = '\n'
    private static readonly ErrorSeparator = ': '
    private static readonly BadParam = 'ActCli: --param must be key=value: '
    private static readonly BadTimeout = 'ActCli: --timeout must be a positive number of seconds: '
    private static readonly NeedArea = 'ActCli: a console, area and verb are required (see --help)'
    private static readonly NeedApprovalId = 'ActCli: an approval id is required'
    private static readonly NeedConsole = 'ActCli: a console is required (see --help)'
    private static readonly NeedGroupId = 'ActCli: a group id is required'
    private static readonly NeedGroupFile = 'ActCli: group queue needs --body-file <path>|- (a JSON { items: [{ action, params?, body? }] })'
    private static readonly BadGroupSpec = 'ActCli: the group spec must be a JSON object with a non-empty items array of { action, params?, body? }'
    private static readonly GroupUsage = 'ActCli: group takes one of: queue, redeem <id>, status <id>'
    private static readonly Usage =
        'pragmatic-act — act on a Pragmatic console as the coordinator identity.\n\n' +
        'Usage:\n' +
        '  pragmatic-act <console> <area> <verb> [--param k=v]... [--body-file <path>|-] [--wait] [--timeout <seconds>] [--approval <id>] [--config <path>]\n' +
        '  pragmatic-act <console> actions [<query>] [--config <path>]\n' +
        '  pragmatic-act <console> approval <id> [--config <path>]\n' +
        '  pragmatic-act [<console>] approvals [--status <s>] [--config <path>]\n' +
        '  pragmatic-act <console> tenants [--config <path>]\n' +
        '  pragmatic-act <console> hives [--config <path>]\n' +
        '  pragmatic-act <console> group queue --body-file <path>|- [--config <path>]\n' +
        '  pragmatic-act <console> group redeem <id> [--config <path>]\n' +
        '  pragmatic-act <console> group status <id> [--config <path>]\n' +
        '  pragmatic-act --help\n\n' +
        'tenants and hives are autonomous reads (no approval). group queue freezes an ordered set of actions under one\n' +
        'approval (spec: a JSON { items: [{ action, params?, body? }] } from --body-file or stdin); the owner approves the\n' +
        'whole group in the console, then group redeem runs every action once, in order, reporting each. group status reads it.\n' +
        'Bodies come only from --body-file <path> or --body-file - (stdin); there is no --body flag.\n' +
        'A queued result carries approve: the console link the owner opens to approve it, as themselves.\n' +
        'approvals lists your own approvals on one console, or on every console when none is named;\n' +
        '--status is one of pending, approved, refused, used, expired.\n' +
        'Exit codes: 0 executed, 2 refused, 3 queued, 4 approval-refused, 5 approval-expired, 6 conflict, 64 usage, 77 auth, 1 error.\n' +
        'approvals exits 0 when listed; on one named console, 77 when the bearer is rejected and 1 on any other failure.\n'

    private static readonly Options = {
        [ActCli.ParamOption]: { type: 'string', multiple: true },
        [ActCli.BodyFileOption]: { type: 'string' },
        [ActCli.WaitOption]: { type: 'boolean' },
        [ActCli.TimeoutOption]: { type: 'string' },
        [ActCli.ApprovalOption]: { type: 'string' },
        [ActCli.ConfigOption]: { type: 'string' },
        [ActCli.StatusOption]: { type: 'string' },
        [ActCli.HelpOption]: { type: 'boolean' },
    } as const

    public constructor(
        private readonly runnerFor: (configPath: string) => Promise<ActRunner>,
        private readonly io: ActCliIo,
        private readonly env: Record<string, string | undefined>,
        private readonly home: string)
    {
    }

    /** Parse and run one command line, returning the process exit code. Never throws. */
    public async Run(argv: readonly string[]): Promise<ExitCode>
    {
        const C = ActCli
        let values: Record<string, unknown>
        let positionals: string[]
        try
        {
            const parsed = parseArgs({ args: [...argv], options: C.Options, allowPositionals: true, strict: true })
            values = parsed.values as Record<string, unknown>
            positionals = parsed.positionals
        }
        catch (err)
        {
            this.io.Stderr((err as Error).message + C.Newline)
            return ExitCode.Usage
        }
        if (values[C.HelpOption] === true)
        {
            this.io.Stdout(C.Usage)
            return ExitCode.Executed
        }
        try
        {
            return await this.Dispatch(values, positionals)
        }
        catch (err)
        {
            return this.Fail(err)
        }
    }

    private async Dispatch(values: Record<string, unknown>, positionals: string[]): Promise<ExitCode>
    {
        const C = ActCli
        const console = positionals[0]
        if (console === undefined)
        {
            throw new ActUsageError(C.NeedConsole)
        }
        const allConsoles = console === C.ApprovalsKeyword && positionals.length === 1
        const listing = allConsoles || positionals[1] === C.ApprovalsKeyword
        const rawStatus = values[C.StatusOption] as string | undefined
        if (rawStatus !== undefined && !listing)
        {
            throw new ActUsageError(C.StatusNotHere)
        }
        if (listing && positionals.length > (allConsoles ? 1 : 2))
        {
            throw new ActUsageError(C.ApprovalsExtra)
        }
        const status = rawStatus === undefined ? undefined : ApprovalStates.Parse(rawStatus)
        const configPath = (values[C.ConfigOption] as string | undefined) ?? ActConfig.DefaultPath(this.env, this.home)
        const runner = await this.runnerFor(configPath)
        if (listing)
        {
            return this.Approvals(runner, allConsoles ? undefined : console, status)
        }
        const second = positionals[1]
        if (second === C.ActionsKeyword)
        {
            return this.Actions(runner, console, positionals[2])
        }
        if (second === C.ApprovalKeyword)
        {
            return this.ApprovalView(runner, console, positionals[2])
        }
        if (second === C.TenantsKeyword && positionals.length === C.ListResourceArity)
        {
            return this.ListResource(runner, console, C.TenantsPath, C.TenantsField)
        }
        if (second === C.HivesKeyword && positionals.length === C.ListResourceArity)
        {
            return this.ListResource(runner, console, C.HivesPath, C.HivesField)
        }
        if (second === C.GroupKeyword)
        {
            return this.Group(runner, console, positionals, values)
        }
        return this.InvokeAction(runner, console, positionals, values)
    }

    private async Actions(runner: ActRunner, console: string, query: string | undefined): Promise<ExitCode>
    {
        const C = ActCli
        const catalogue = await runner.Catalogue(console)
        const actions = catalogue.Search(query ?? C.AllActions).map(a => ({
            [C.ActionField]: a.ActionId,
            [C.MethodField]: a.Method,
            [C.PatternField]: a.Pattern,
            [C.CeilingField]: a.Ceiling,
            [C.LevelField]: a.Level,
        }))
        this.Print({ [C.ConsoleField]: console, [C.ActionsField]: actions })
        return ExitCode.Executed
    }

    private async ApprovalView(runner: ActRunner, console: string, id: string | undefined): Promise<ExitCode>
    {
        if (id === undefined)
        {
            throw new ActUsageError(ActCli.NeedApprovalId)
        }
        const view = await runner.Approval(console, id)
        this.Print(view.ToJson())
        return ExitCode.Executed
    }

    /**
     * The caller's own approvals: `{ console?, approvals: [{ console, ...view }], errors: [{ console, error }] }`. Across
     * every console a failing console is only an `errors` entry (exit 0, so a mixed fleet still lists); on one named
     * console nothing was listed, so a rejected bearer exits 77 and any other failure 1 — the document is printed either way.
     */
    private async Approvals(runner: ActRunner, console: string | undefined, status: ApprovalState | undefined): Promise<ExitCode>
    {
        const C = ActCli
        const listing = await runner.Approvals(status, console)
        const json: Record<string, unknown> = {}
        if (console !== undefined)
        {
            json[C.ConsoleField] = console
        }
        json[C.ApprovalsField] = listing.Approvals.map(a => ({ [C.ConsoleField]: a.Console, ...a.Approval.ToJson() }))
        json[C.ErrorsField] = listing.Errors.map(e => ({ [C.ConsoleField]: e.Console, [C.ErrorField]: e.Error }))
        this.Print(json)
        return console === undefined ? ExitCode.Executed : C.ListingExit(listing)
    }

    private static ListingExit(listing: ApprovalListing): ExitCode
    {
        if (listing.Errors.length === 0)
        {
            return ExitCode.Executed
        }
        return listing.Errors.some(e => e.Auth) ? ExitCode.Auth : ExitCode.Error
    }

    /** `tenants` / `hives`: an autonomous read of the console's resource list, printed as `{ console, <field>: <body> }`. */
    private async ListResource(runner: ActRunner, console: string, path: string, field: string): Promise<ExitCode>
    {
        const C = ActCli
        const body = await runner.Read(console, path)
        this.Print({ [C.ConsoleField]: console, [field]: body })
        return ExitCode.Executed
    }

    private async Group(runner: ActRunner, console: string, positionals: string[], values: Record<string, unknown>): Promise<ExitCode>
    {
        const C = ActCli
        const sub = positionals[2]
        if (sub === C.QueueKeyword)
        {
            return this.GroupQueue(runner, console, values)
        }
        if (sub === C.RedeemKeyword)
        {
            return this.GroupRedeem(runner, console, positionals[3], false)
        }
        if (sub === C.StatusKeyword)
        {
            return this.GroupRedeem(runner, console, positionals[3], true)
        }
        throw new ActUsageError(C.GroupUsage)
    }

    private async GroupQueue(runner: ActRunner, console: string, values: Record<string, unknown>): Promise<ExitCode>
    {
        const C = ActCli
        const bytes = await this.Body(values[C.BodyFileOption] as string | undefined)
        if (bytes === undefined)
        {
            throw new ActUsageError(C.NeedGroupFile)
        }
        const items = C.ParseGroupSpec(bytes)
        const outcome = await runner.QueueGroup(console, items)
        this.Print(outcome.ToJson())
        return C.GroupExit(outcome.Kind)
    }

    /** `redeem <id>` executes an approved group; `status <id>` reads it. Shared because both take just the group id. */
    private async GroupRedeem(runner: ActRunner, console: string, groupId: string | undefined, statusOnly: boolean): Promise<ExitCode>
    {
        const C = ActCli
        if (groupId === undefined)
        {
            throw new ActUsageError(C.NeedGroupId)
        }
        const outcome = statusOnly ? await runner.GroupStatus(console, groupId) : await runner.RedeemGroup(console, groupId)
        this.Print(outcome.ToJson())
        return C.GroupExit(outcome.Kind)
    }

    private async InvokeAction(runner: ActRunner, console: string, positionals: string[], values: Record<string, unknown>): Promise<ExitCode>
    {
        const C = ActCli
        const area = positionals[1]
        const verb = positionals[2]
        if (area === undefined || verb === undefined)
        {
            throw new ActUsageError(C.NeedArea)
        }
        const profile = runner.Profile(console)
        const actionId = [profile.Kind, area, verb].join(C.IdSeparator)
        const params = C.Params(values[C.ParamOption] as string[] | undefined)
        const body = await this.Body(values[C.BodyFileOption] as string | undefined)
        const options: InvokeOptions = {
            Wait: values[C.WaitOption] === true,
            ApprovalId: values[C.ApprovalOption] as string | undefined,
            TimeoutMs: C.Timeout(values[C.TimeoutOption] as string | undefined),
        }
        const outcome = await runner.Invoke(console, actionId, params, body, options)
        const json = outcome.ToJson()
        if (outcome.Kind === OutcomeKind.Queued)
        {
            this.AddNext(json, console, area, verb, values, outcome)
        }
        this.Print(json)
        return C.ExitFor(outcome.Kind)
    }

    private AddNext(json: Record<string, unknown>, console: string, area: string, verb: string, values: Record<string, unknown>, outcome: ActOutcome): void
    {
        const C = ActCli
        const parts = [C.ProgramName, console, area, verb]
        for (const [key, value] of C.Params(values[C.ParamOption] as string[] | undefined))
        {
            parts.push(C.ParamFlag, key + C.ParamSeparator + value)
        }
        const bodyFile = values[C.BodyFileOption] as string | undefined
        if (bodyFile !== undefined)
        {
            parts.push(C.BodyFileFlag, bodyFile)
        }
        parts.push(C.ApprovalFlag, outcome.Approval?.Id ?? C.NoApprovalId)
        const config = values[C.ConfigOption] as string | undefined
        if (config !== undefined)
        {
            parts.push(C.ConfigFlag, config)
        }
        json[C.NextField] = parts.join(' ')
        const approveAt = outcome.ApproveAt()
        if (approveAt !== undefined)
        {
            json[C.ApproveField] = approveAt
        }
        if (bodyFile === C.StdinMarker)
        {
            json[C.NoteField] = C.StdinNote
        }
    }

    private async Body(bodyFile: string | undefined): Promise<Uint8Array | undefined>
    {
        if (bodyFile === undefined)
        {
            return undefined
        }
        if (bodyFile === ActCli.StdinMarker)
        {
            return this.io.ReadStdin()
        }
        return this.io.ReadFile(bodyFile)
    }

    private Fail(err: unknown): ExitCode
    {
        const C = ActCli
        if (err instanceof ActUsageError || err instanceof ActConfigError)
        {
            this.io.Stderr(err.message + C.Newline)
            return ExitCode.Usage
        }
        if (err instanceof ConsoleAuthError)
        {
            this.io.Stderr(err.message + C.Newline)
            return ExitCode.Auth
        }
        const error = err as Error
        this.io.Stderr(error.name + C.ErrorSeparator + error.message + C.Newline)
        return ExitCode.Error
    }

    private Print(value: Record<string, unknown>): void
    {
        const C = ActCli
        this.io.Stdout(JSON.stringify(value, undefined, C.Indent) + C.Newline)
    }

    private static Params(raw: string[] | undefined): ReadonlyMap<string, string>
    {
        const C = ActCli
        const map = new Map<string, string>()
        for (const entry of raw ?? [])
        {
            const index = entry.indexOf(C.ParamSeparator)
            if (index <= 0)
            {
                throw new ActUsageError(C.BadParam + entry)
            }
            map.set(entry.slice(0, index), entry.slice(index + 1))
        }
        return map
    }

    private static Timeout(raw: string | undefined): number | undefined
    {
        const C = ActCli
        if (raw === undefined)
        {
            return undefined
        }
        const seconds = Number(raw)
        if (!Number.isFinite(seconds) || seconds <= 0)
        {
            throw new ActUsageError(C.BadTimeout + raw)
        }
        return seconds * C.MsPerSecond
    }

    /** Parse a group spec `{ items: [{ action, params?, body? }] }` into ordered inputs. Errors never echo a body (it
     *  may carry a Sensitive value). */
    private static ParseGroupSpec(bytes: Uint8Array): readonly GroupItemInput[]
    {
        const C = ActCli
        let parsed: unknown
        try
        {
            parsed = JSON.parse(Buffer.from(bytes).toString('utf8'))
        }
        catch
        {
            throw new ActUsageError(C.BadGroupSpec)
        }
        const items = C.SpecField(parsed, C.SpecItemsField)
        if (!Array.isArray(items) || items.length === 0)
        {
            throw new ActUsageError(C.BadGroupSpec)
        }
        return items.map(entry => C.ParseSpecItem(entry))
    }

    private static ParseSpecItem(entry: unknown): GroupItemInput
    {
        const C = ActCli
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry))
        {
            throw new ActUsageError(C.BadGroupSpec)
        }
        const record = entry as Record<string, unknown>
        const action = record[C.SpecActionField]
        if (typeof action !== 'string' || action.length === 0)
        {
            throw new ActUsageError(C.BadGroupSpec)
        }
        return { Action: action, Params: C.SpecParams(record[C.SpecParamsField]), Body: record[C.SpecBodyField] }
    }

    private static SpecParams(value: unknown): ReadonlyMap<string, string>
    {
        const C = ActCli
        const map = new Map<string, string>()
        if (value === undefined)
        {
            return map
        }
        if (value === null || typeof value !== 'object' || Array.isArray(value))
        {
            throw new ActUsageError(C.BadGroupSpec)
        }
        for (const [key, raw] of Object.entries(value as Record<string, unknown>))
        {
            if (typeof raw !== 'string')
            {
                throw new ActUsageError(C.BadGroupSpec)
            }
            map.set(key, raw)
        }
        return map
    }

    private static SpecField(value: unknown, key: string): unknown
    {
        return value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined
    }

    private static GroupExit(kind: GroupOutcomeKind): ExitCode
    {
        switch (kind)
        {
            case GroupOutcomeKind.Executed:
            case GroupOutcomeKind.Status:
                return ExitCode.Executed
            case GroupOutcomeKind.Queued:
                return ExitCode.Queued
            case GroupOutcomeKind.Refused:
            case GroupOutcomeKind.RefusedByServer:
                return ExitCode.Refused
            case GroupOutcomeKind.Conflict:
                return ExitCode.Conflict
        }
    }

    private static ExitFor(kind: OutcomeKind): ExitCode
    {
        switch (kind)
        {
            case OutcomeKind.Executed:
                return ExitCode.Executed
            case OutcomeKind.Refused:
                return ExitCode.Refused
            case OutcomeKind.Queued:
                return ExitCode.Queued
            case OutcomeKind.ApprovalRefused:
                return ExitCode.ApprovalRefused
            case OutcomeKind.ApprovalExpired:
                return ExitCode.ApprovalExpired
            case OutcomeKind.Conflict:
                return ExitCode.Conflict
        }
    }
}
