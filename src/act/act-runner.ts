import type { ActConfig, ConsoleProfile } from './act-config.js'
import { AutomationClient } from '../automation-client.js'
import { ConsoleAuthError, ConsoleCallError, ConsoleClient } from '../console/console-client.js'
import { GroupOutcome } from './group-outcome.js'
import { GroupRequest, type GroupItemInput } from './group-request.js'
import type { HttpResponse } from '../http/http-response.js'
import { KmsEcSigner } from '../credential/kms-ec-signer.js'
import { SignerCache, type SignerFactory } from '../credential/signer-cache.js'
import { OidcDiscovery } from './oidc-discovery.js'
import { ActionCatalogue, AutomationLevel, type CatalogueAction } from './action-catalogue.js'
import { ActionRequest } from './action-request.js'
import { ApprovalWatcher, ApprovalView, ApprovalState, ApprovalStates } from './approval-watcher.js'
import { ActOutcome } from './act-outcome.js'
import { ActUsageError } from './act-usage-error.js'
import { InvokeKind, QueuedApproval, type InvokeResult } from '../console/invoke-result.js'

/** Everything a single `act` invocation may carry beyond the action itself. */
export interface InvokeOptions
{
    Wait: boolean
    ApprovalId?: string
    TimeoutMs?: number
    PollMs?: number
}

/** One catalogued action, tagged with the name of the console that offers it. */
export interface ConsoleAction
{
    Console: string
    Action: CatalogueAction
}

/**
 * A console that could not be read (unreachable, refused, malformed); `Error` is the error's name and message only, and
 * `Auth` is true only when the console rejected the bearer (a `ConsoleAuthError`), so a face can map it to its auth exit.
 */
export interface ConsoleError
{
    Console: string
    Error: string
    Auth: boolean
}

/** A console whose catalogue could not be read (the Lane E name, kept for compatibility). */
export type ConsoleSearchError = ConsoleError

/** The result of a (possibly cross-console) catalogue search: matches plus the consoles that failed. */
export interface CatalogueSearch
{
    Actions: readonly ConsoleAction[]
    Errors: readonly ConsoleSearchError[]
}

/** One of the caller's own approvals, tagged with the name of the console that holds it. */
export interface ConsoleApproval
{
    Console: string
    Approval: ApprovalView
}

/** The caller's own approvals across one or every console, plus the consoles that could not list them. */
export interface ApprovalListing
{
    Approvals: readonly ConsoleApproval[]
    Errors: readonly ConsoleError[]
}

/** What a per-console fan-out gathers: the items read, plus the consoles that failed. */
interface FanOut<T>
{
    Items: readonly T[]
    Errors: readonly ConsoleError[]
}

/**
 * The one home of the caller logic (design §14): resolve a console and its catalogued action, enforce the restrictive
 * short-circuit locally (a `None` level with no approval is refused without a call — §5.3 "never attempts"), then drive
 * the server's gate and relay its verdict as a structured `ActOutcome`. Enforcement stays on the server; this core
 * never treats anything as executed unless the server executed it, never retries a refusal, and reuses the one frozen
 * `ActionRequest` for a queued request and its redeem so the digest matches. The CLI and the MCP adapter are thin faces
 * over this.
 */
export class ActRunner
{
    public static readonly DefaultPollMs = 5000
    public static readonly DefaultTimeoutMs = 900000
    private static readonly ActionsSuffix = '/actions'
    private static readonly ApprovalsSuffix = '/approvals'
    private static readonly PathSeparator = '/'
    private static readonly StatusQuery = '?status='
    private static readonly NoQuery = ''
    private static readonly NoArea = ''
    private static readonly ApprovalsField = 'approvals'
    private static readonly MalformedList = 'ActRunner: malformed approvals list'
    private static readonly IdSeparator = '.'
    private static readonly UsedReason = 'used'
    private static readonly CeilingReason = 'ceiling'
    private static readonly SettingReason = 'setting'
    private static readonly UnknownConsole = 'ActRunner: unknown console: '
    private static readonly UnknownAction = 'ActRunner: unknown action '
    private static readonly DidYouMean = '. Did you mean: '
    private static readonly NoMatches = '. Run the actions command to list the catalogue.'
    private static readonly MaxSuggestions = 5
    private static readonly ErrorSeparator = ': '
    private static readonly UnknownError = 'Error: the console request failed'
    private static readonly GroupsSuffix = '/groups'
    private static readonly RedeemSuffix = '/redeem'
    private static readonly PostMethod = 'POST'
    private static readonly ReportField = 'report'
    private static readonly ReasonField = 'reason'
    private static readonly IndexField = 'index'
    private static readonly GroupActionField = 'action'
    private static readonly CeilingField = 'ceiling'
    private static readonly AcceptedStatus = 202
    private static readonly OkStatus = 200
    private static readonly ForbiddenStatus = 403
    private static readonly ConflictStatus = 409
    private static readonly UnprocessableStatus = 422
    private static readonly MalformedGroup = 'ActRunner: malformed group response'

    private readonly clients = new Map<string, AutomationClient>()
    private readonly catalogues = new Map<string, ActionCatalogue>()

    public constructor(
        private readonly config: ActConfig,
        private readonly clientFor: (profile: ConsoleProfile) => Promise<AutomationClient>,
        private readonly watcherFor: (read: (path: string) => Promise<unknown>) => ApprovalWatcher)
    {
    }

    /**
     * The production runner: KMS signers cached per distinct key (a profile's own `Kms` when it names one, else the
     * config's top-level key), per-console discovery + AutomationClient, and a real-clock watcher. Inject `signerFor`
     * in tests to build signers without reaching KMS.
     */
    public static Create(config: ActConfig, options?: { signerFor?: SignerFactory }): ActRunner
    {
        const discovery = new OidcDiscovery()
        const signers = new SignerCache(options?.signerFor ?? (settings => KmsEcSigner.Create(settings)))
        const clientFor = async (profile: ConsoleProfile): Promise<AutomationClient> =>
        {
            const signer = await signers.For(profile.Kms ?? config.Kms)
            const tokenEndpoint = await discovery.TokenEndpoint(profile.Issuer)
            return new AutomationClient(signer, profile.ClientId, profile.Issuer, tokenEndpoint, new ConsoleClient(profile.BaseUrl))
        }
        const watcherFor = (read: (path: string) => Promise<unknown>): ApprovalWatcher =>
            new ApprovalWatcher(read, ms => new Promise<void>(resolve => setTimeout(resolve, ms)), () => new Date())
        return new ActRunner(config, clientFor, watcherFor)
    }

    /** The console's catalogue: the copy cached for the runner's lifetime, or a first fetch from its own `GET <automation prefix>/actions`. */
    public async Catalogue(console: string): Promise<ActionCatalogue>
    {
        return this.catalogues.get(console) ?? await this.FetchCatalogue(console)
    }

    /** Fetches the console's catalogue from its own `GET <automation prefix>/actions` and (re)caches it, replacing any stale copy. */
    private async FetchCatalogue(console: string): Promise<ActionCatalogue>
    {
        const profile = this.Profile(console)
        const client = await this.ClientFor(console)
        const catalogue = ActionCatalogue.FromBody(await client.Get(profile.Resource, profile.AutomationPrefix + ActRunner.ActionsSuffix), profile.Kind)
        this.catalogues.set(console, catalogue)
        return catalogue
    }

    /**
     * Resolves `actionId` on `console` to its catalogued action, refetching the catalogue once if the cached copy does
     * not carry it — so an action deployed to the console after the catalogue was first read (e.g. a control-plane
     * self-upgrade that adds a governed action) is callable without restarting the runner. A genuinely unknown action
     * triggers at most one refetch; the returned catalogue (fresh when a refetch happened) is the one the caller forms
     * its "unknown action" error from, so the near-match suggestions reflect the live catalogue.
     */
    private async Resolve(console: string, actionId: string): Promise<{ action: CatalogueAction | undefined; catalogue: ActionCatalogue }>
    {
        const cached = this.catalogues.get(console)
        if (cached === undefined)
        {
            const fresh = await this.FetchCatalogue(console)
            return { action: fresh.Find(actionId), catalogue: fresh }
        }
        const hit = cached.Find(actionId)
        if (hit !== undefined)
        {
            return { action: hit, catalogue: cached }
        }
        const refreshed = await this.FetchCatalogue(console)
        return { action: refreshed.Find(actionId), catalogue: refreshed }
    }

    /** The configured console profiles, in config order. */
    public Consoles(): readonly ConsoleProfile[]
    {
        return [...this.config.Consoles.values()]
    }

    /** Search one console (or every console concurrently); a console that fails is reported in `Errors` and never hides the others. */
    public async Search(query: string, console?: string): Promise<CatalogueSearch>
    {
        const result = await this.FanOut(console, async name => (await this.Catalogue(name)).Search(query).map(action => ({ Console: name, Action: action })))
        return { Actions: result.Items, Errors: result.Errors }
    }

    /**
     * The caller's own approvals (the console's `GET <automation prefix>/approvals`, which answers a service principal with
     * only what it submitted), on one console or every console concurrently, optionally filtered by `status`. An invalid
     * status or an unknown console is an `ActUsageError` before any call; a console that is unreachable, refuses (an older
     * console answers 403 here) or answers malformed is an `Errors` entry and never hides the others. The preview is
     * dropped by `ApprovalView`; the link is carried, never fetched.
     */
    public async Approvals(status?: ApprovalState, console?: string): Promise<ApprovalListing>
    {
        const R = ActRunner
        const query = status === undefined ? R.NoQuery : R.StatusQuery + encodeURIComponent(ApprovalStates.Parse(status))
        const result = await this.FanOut(console, async name =>
        {
            const client = await this.ClientFor(name)
            const profile = this.Profile(name)
            const views = R.ListOf(await client.Get(profile.Resource, profile.AutomationPrefix + R.ApprovalsSuffix + query))
            return views.map(approval => ({ Console: name, Approval: approval }))
        })
        return { Approvals: result.Items, Errors: result.Errors }
    }

    /**
     * The one per-console fan-out (Search and Approvals): `read` runs for one named console (an unknown name is an
     * `ActUsageError`, thrown before any call) or every configured console concurrently, and a console whose read throws
     * becomes an error entry carrying the error's name and message only — never a raw stringified value, so a bearer or
     * body a non-Error might carry can never surface.
     */
    private async FanOut<T>(console: string | undefined, read: (name: string) => Promise<readonly T[]>): Promise<FanOut<T>>
    {
        const R = ActRunner
        const names = console === undefined ? this.Consoles().map(p => p.Name) : [this.Profile(console).Name]
        const results = await Promise.all(names.map(async (name): Promise<FanOut<T>> =>
        {
            try
            {
                return { Items: await read(name), Errors: [] }
            }
            catch (err)
            {
                const text = err instanceof Error ? err.name + R.ErrorSeparator + err.message : R.UnknownError
                return { Items: [], Errors: [{ Console: name, Error: text, Auth: err instanceof ConsoleAuthError }] }
            }
        }))
        return {
            Items: results.flatMap(r => r.Items),
            Errors: results.flatMap(r => r.Errors),
        }
    }

    /** The views of an own-approvals list body `{ approvals: [<view>] }`; anything else is malformed. */
    private static ListOf(body: unknown): readonly ApprovalView[]
    {
        const R = ActRunner
        const list = body !== null && typeof body === 'object' ? (body as Record<string, unknown>)[R.ApprovalsField] : undefined
        if (!Array.isArray(list))
        {
            throw new Error(R.MalformedList)
        }
        return list.map(entry => ApprovalView.FromBody(entry))
    }

    /** Invoke `actionId` on `console`: refuse-locally a None, else drive the gate and relay the server's verdict. */
    public Invoke(console: string, actionId: string, params: ReadonlyMap<string, string>, body: Uint8Array | undefined, options: InvokeOptions): Promise<ActOutcome>
    {
        return this.Act(console, actionId, options, action => ActionRequest.Build(action, params, body))
    }

    /** As `Invoke`, but the body is a JSON value that is frozen to its canonical bytes (so a reordered object redeems a queued approval). */
    public InvokeValue(console: string, actionId: string, params: ReadonlyMap<string, string>, body: unknown, options: InvokeOptions): Promise<ActOutcome>
    {
        return this.Act(console, actionId, options, action => ActionRequest.FromValue(action, params, body))
    }

    /** A plain authenticated read of `path` on `console`, bearing a service token: the structured 2xx body. Used by the
     *  autonomous read commands (tenant and hive enumeration) — a read is never queued or approved. */
    public async Read(console: string, path: string): Promise<unknown>
    {
        const profile = this.Profile(console)
        const client = await this.ClientFor(console)
        return client.Get(profile.Resource, path)
    }

    /**
     * Freeze and queue an ordered group of catalogued actions on `console` under one approval. The restrictive
     * short-circuit is enforced locally: if any item's level is `None` (no approval can carry it), nothing is sent and
     * the group is refused — mirroring single invoke's "never attempts". Otherwise the whole ordered set is POSTed and
     * the server's verdict relayed: queued (one human must approve the group), refused (an item outside its ceiling, the
     * kill switch), or refused-by-server (the ceiling wall). A queued group is never a success.
     */
    public async QueueGroup(console: string, items: readonly GroupItemInput[]): Promise<GroupOutcome>
    {
        const R = ActRunner
        const profile = this.Profile(console)
        const catalogue = await this.Catalogue(console)
        const request = GroupRequest.Build(catalogue, items)
        const none = request.Actions.findIndex(a => a.Level === AutomationLevel.None)
        if (none >= 0)
        {
            const action = request.Actions[none]
            const reason = action.Ceiling === AutomationLevel.None ? R.CeilingReason : R.SettingReason
            return GroupOutcome.Refused(profile.Name, profile.ConsoleUrl, reason, none, action.ActionId, action.Ceiling)
        }
        const client = await this.ClientFor(console)
        const response = await client.Call(profile.Resource, R.PostMethod, R.GroupsPathOf(profile), request.Bytes)
        return this.MapQueue(response, profile)
    }

    /** Redeem an approved group once: the server executes each item in order and answers the per-item report. A second
     *  redeem, or a group that is not this principal's / not approved / expired / already used, comes back a conflict. */
    public async RedeemGroup(console: string, groupId: string): Promise<GroupOutcome>
    {
        const R = ActRunner
        const profile = this.Profile(console)
        const client = await this.ClientFor(console)
        const path = R.GroupsPathOf(profile) + R.PathSeparator + encodeURIComponent(groupId) + R.RedeemSuffix
        const response = await client.Call(profile.Resource, R.PostMethod, path, undefined)
        return this.MapRedeem(response, profile)
    }

    /** Read one group's current status (pending / approved / refused / used / expired), to decide whether to redeem. */
    public async GroupStatus(console: string, groupId: string): Promise<GroupOutcome>
    {
        const R = ActRunner
        const profile = this.Profile(console)
        const client = await this.ClientFor(console)
        const body = await client.Get(profile.Resource, R.GroupsPathOf(profile) + R.PathSeparator + encodeURIComponent(groupId))
        const summary = GroupOutcome.SummaryFrom(body)
        if (summary === undefined)
        {
            throw new Error(R.MalformedGroup)
        }
        return GroupOutcome.Status(profile.Name, profile.ConsoleUrl, summary)
    }

    private static GroupsPathOf(profile: ConsoleProfile): string
    {
        return profile.AutomationPrefix + ActRunner.GroupsSuffix
    }

    private MapQueue(response: HttpResponse, profile: ConsoleProfile): GroupOutcome
    {
        const R = ActRunner
        const body = response.Body
        switch (response.Status)
        {
            case R.AcceptedStatus:
            {
                const summary = GroupOutcome.SummaryFrom(body)
                if (summary === undefined)
                {
                    throw new ConsoleCallError(response.Status, body)
                }
                return GroupOutcome.Queued(profile.Name, profile.ConsoleUrl, summary)
            }
            case R.UnprocessableStatus:
                return GroupOutcome.Refused(profile.Name, profile.ConsoleUrl, R.FieldStr(body, R.ReasonField), R.FieldNum(body, R.IndexField), R.FieldStr(body, R.GroupActionField), R.FieldStr(body, R.CeilingField))
            case R.ForbiddenStatus:
                return GroupOutcome.RefusedByServer(profile.Name, profile.ConsoleUrl, R.FieldStr(body, R.ReasonField), R.FieldStr(body, R.GroupActionField), R.FieldStr(body, R.CeilingField), response.Status)
            default:
                throw new ConsoleCallError(response.Status, body)
        }
    }

    private MapRedeem(response: HttpResponse, profile: ConsoleProfile): GroupOutcome
    {
        const R = ActRunner
        const body = response.Body
        switch (response.Status)
        {
            case R.OkStatus:
                return GroupOutcome.Executed(profile.Name, profile.ConsoleUrl, R.Field(body, R.ReportField))
            case R.ConflictStatus:
                return GroupOutcome.Conflict(profile.Name, profile.ConsoleUrl, R.FieldStr(body, R.ReasonField), response.Status)
            case R.ForbiddenStatus:
                return GroupOutcome.RefusedByServer(profile.Name, profile.ConsoleUrl, R.FieldStr(body, R.ReasonField), R.FieldStr(body, R.GroupActionField), R.FieldStr(body, R.CeilingField), response.Status)
            default:
                throw new ConsoleCallError(response.Status, body)
        }
    }

    private static Field(body: unknown, key: string): unknown
    {
        return body !== null && typeof body === 'object' ? (body as Record<string, unknown>)[key] : undefined
    }

    private static FieldStr(body: unknown, key: string): string | undefined
    {
        const value = ActRunner.Field(body, key)
        return typeof value === 'string' ? value : undefined
    }

    private static FieldNum(body: unknown, key: string): number | undefined
    {
        const value = ActRunner.Field(body, key)
        return typeof value === 'number' ? value : undefined
    }

    private async Act(console: string, actionId: string, options: InvokeOptions, build: (action: CatalogueAction) => ActionRequest): Promise<ActOutcome>
    {
        const R = ActRunner
        const profile = this.Profile(console)
        const { action, catalogue } = await this.Resolve(console, actionId)
        if (action === undefined)
        {
            throw new ActUsageError(R.Unknown(actionId, catalogue))
        }
        if (action.Level === AutomationLevel.None && options.ApprovalId === undefined)
        {
            const reason = action.Ceiling === AutomationLevel.None ? R.CeilingReason : R.SettingReason
            return ActOutcome.RefusedLocal(profile.Name, profile.ConsoleUrl, actionId, action.Ceiling, reason)
        }
        const request = build(action)
        const client = await this.ClientFor(console)
        const result = await client.Invoke(profile.Resource, request.Method, request.Path, request.Body, options.ApprovalId)
        if (result.Kind === InvokeKind.Queued && options.Wait)
        {
            return this.AwaitAndRedeem(profile, actionId, request, result, client, options)
        }
        return this.Map(result, profile, actionId)
    }

    /** A one-shot read of one approval's current view. */
    public async Approval(console: string, approvalId: string): Promise<ApprovalView>
    {
        const profile = this.Profile(console)
        const client = await this.ClientFor(console)
        return ApprovalView.FromBody(await client.Get(profile.Resource, ActRunner.ApprovalsPrefixOf(profile) + encodeURIComponent(approvalId)))
    }

    private async AwaitAndRedeem(profile: ConsoleProfile, actionId: string, request: ActionRequest, queued: InvokeResult, client: AutomationClient, options: InvokeOptions): Promise<ActOutcome>
    {
        const R = ActRunner
        const read = (path: string): Promise<unknown> => client.Get(profile.Resource, path)
        const watcher = this.watcherFor(read)
        const poll = options.PollMs ?? R.DefaultPollMs
        const timeout = options.TimeoutMs ?? R.DefaultTimeoutMs
        const view = await watcher.Await(queued.Approval!.Id, timeout, poll, R.ApprovalsPrefixOf(profile))
        switch (view.State)
        {
            case ApprovalState.Approved:
            {
                const redeem = await client.Invoke(profile.Resource, request.Method, request.Path, request.Body, view.Id)
                return this.Map(redeem, profile, actionId)
            }
            case ApprovalState.Refused:
                return ActOutcome.ApprovalRefused(profile.Name, profile.ConsoleUrl, actionId, view)
            case ApprovalState.Expired:
                return ActOutcome.ApprovalExpired(profile.Name, profile.ConsoleUrl, actionId, view)
            case ApprovalState.Used:
                return ActOutcome.Conflict(profile.Name, profile.ConsoleUrl, actionId, R.UsedReason, undefined)
            default:
                return this.Map(queued, profile, actionId)
        }
    }

    /** `<automation prefix>/approvals/`: where one approval of this console is read. */
    private static ApprovalsPrefixOf(profile: ConsoleProfile): string
    {
        return profile.AutomationPrefix + ActRunner.ApprovalsSuffix + ActRunner.PathSeparator
    }

    private Map(result: InvokeResult, profile: ConsoleProfile, actionId: string): ActOutcome
    {
        const R = ActRunner
        switch (result.Kind)
        {
            case InvokeKind.Ok:
                return ActOutcome.Executed(profile.Name, profile.ConsoleUrl, actionId, result.Status, result.Body)
            case InvokeKind.Refused:
                return ActOutcome.RefusedByServer(profile.Name, profile.ConsoleUrl, actionId, result.ActionId, result.Ceiling, result.Reason, result.Status)
            case InvokeKind.Conflict:
                return ActOutcome.Conflict(profile.Name, profile.ConsoleUrl, actionId, result.Reason, result.Status)
            case InvokeKind.Queued:
                return ActOutcome.Queued(profile.Name, profile.ConsoleUrl, actionId, R.ViewOf(result.Approval!, actionId), result.Status)
        }
    }

    private async ClientFor(console: string): Promise<AutomationClient>
    {
        const cached = this.clients.get(console)
        if (cached !== undefined)
        {
            return cached
        }
        const client = await this.clientFor(this.Profile(console))
        this.clients.set(console, client)
        return client
    }

    /** The configured profile for `console`, or an `ActUsageError` for an unknown console (used by the CLI to form the action id). */
    public Profile(console: string): ConsoleProfile
    {
        const profile = this.config.Consoles.get(console)
        if (profile === undefined)
        {
            throw new ActUsageError(ActRunner.UnknownConsole + console)
        }
        return profile
    }

    /** The pending approval from a 202, projected to the lean view the outcome carries. */
    private static ViewOf(approval: QueuedApproval, requestedAction: string): ApprovalView
    {
        const state = ApprovalStates.Is(approval.Status) ? approval.Status : ApprovalState.Pending
        return new ApprovalView(approval.Id, state, approval.ActionId ?? requestedAction, approval.ExpiresAt, undefined, undefined, undefined, approval.Link)
    }

    private static Unknown(actionId: string, catalogue: ActionCatalogue): string
    {
        const R = ActRunner
        const area = actionId.split(R.IdSeparator)[1] ?? R.NoArea
        const matches = catalogue.Search(area).map(a => a.ActionId).slice(0, R.MaxSuggestions)
        const tail = matches.length > 0 ? R.DidYouMean + matches.join(', ') : R.NoMatches
        return R.UnknownAction + actionId + tail
    }
}
