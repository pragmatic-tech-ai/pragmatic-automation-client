import type { ActConfig, ConsoleProfile } from './act-config.js'
import { AutomationClient } from '../automation-client.js'
import { ConsoleClient } from '../console/console-client.js'
import { KmsEcSigner } from '../credential/kms-ec-signer.js'
import type { IEcSigner } from '../crypto/ec-signer.js'
import { OidcDiscovery } from './oidc-discovery.js'
import { ActionCatalogue, AutomationLevel } from './action-catalogue.js'
import { ActionRequest } from './action-request.js'
import { ApprovalWatcher, ApprovalView, ApprovalState } from './approval-watcher.js'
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
    private static readonly ActionsPath = '/api/automation/actions'
    private static readonly ApprovalsPrefix = '/api/automation/approvals/'
    private static readonly IdSeparator = '.'
    private static readonly UsedReason = 'used'
    private static readonly CeilingReason = 'ceiling'
    private static readonly SettingReason = 'setting'
    private static readonly UnknownConsole = 'ActRunner: unknown console: '
    private static readonly UnknownAction = 'ActRunner: unknown action '
    private static readonly DidYouMean = '. Did you mean: '
    private static readonly NoMatches = '. Run the actions command to list the catalogue.'
    private static readonly MaxSuggestions = 5

    private readonly clients = new Map<string, AutomationClient>()
    private readonly catalogues = new Map<string, ActionCatalogue>()

    public constructor(
        private readonly config: ActConfig,
        private readonly clientFor: (profile: ConsoleProfile) => Promise<AutomationClient>,
        private readonly watcherFor: (read: (path: string) => Promise<unknown>) => ApprovalWatcher)
    {
    }

    /** The production runner: a shared KMS signer (built once), per-console discovery + AutomationClient, and a real-clock watcher. */
    public static Create(config: ActConfig): ActRunner
    {
        const discovery = new OidcDiscovery()
        let signer: IEcSigner | undefined
        const clientFor = async (profile: ConsoleProfile): Promise<AutomationClient> =>
        {
            if (signer === undefined)
            {
                signer = await KmsEcSigner.Create(config.Kms)
            }
            const tokenEndpoint = await discovery.TokenEndpoint(profile.Issuer)
            return new AutomationClient(signer, profile.ClientId, profile.Issuer, tokenEndpoint, new ConsoleClient(profile.BaseUrl))
        }
        const watcherFor = (read: (path: string) => Promise<unknown>): ApprovalWatcher =>
            new ApprovalWatcher(read, ms => new Promise<void>(resolve => setTimeout(resolve, ms)), () => new Date())
        return new ActRunner(config, clientFor, watcherFor)
    }

    /** The console's catalogue, fetched from its own GET /api/automation/actions and cached for the runner's lifetime. */
    public async Catalogue(console: string): Promise<ActionCatalogue>
    {
        const cached = this.catalogues.get(console)
        if (cached !== undefined)
        {
            return cached
        }
        const profile = this.Profile(console)
        const client = await this.ClientFor(console)
        const catalogue = ActionCatalogue.FromBody(await client.Get(profile.Resource, ActRunner.ActionsPath), profile.Kind)
        this.catalogues.set(console, catalogue)
        return catalogue
    }

    /** Invoke `actionId` on `console`: refuse-locally a None, else drive the gate and relay the server's verdict. */
    public async Invoke(console: string, actionId: string, params: ReadonlyMap<string, string>, body: Uint8Array | undefined, options: InvokeOptions): Promise<ActOutcome>
    {
        const R = ActRunner
        const profile = this.Profile(console)
        const catalogue = await this.Catalogue(console)
        const action = catalogue.Find(actionId)
        if (action === undefined)
        {
            throw new ActUsageError(R.Unknown(actionId, catalogue))
        }
        if (action.Level === AutomationLevel.None && options.ApprovalId === undefined)
        {
            const reason = action.Ceiling === AutomationLevel.None ? R.CeilingReason : R.SettingReason
            return ActOutcome.RefusedLocal(profile.Name, profile.ConsoleUrl, actionId, action.Ceiling, reason)
        }
        const request = ActionRequest.Build(action, params, body)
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
        return ApprovalView.FromBody(await client.Get(profile.Resource, ActRunner.ApprovalsPrefix + encodeURIComponent(approvalId)))
    }

    private async AwaitAndRedeem(profile: ConsoleProfile, actionId: string, request: ActionRequest, queued: InvokeResult, client: AutomationClient, options: InvokeOptions): Promise<ActOutcome>
    {
        const R = ActRunner
        const read = (path: string): Promise<unknown> => client.Get(profile.Resource, path)
        const watcher = this.watcherFor(read)
        const poll = options.PollMs ?? R.DefaultPollMs
        const timeout = options.TimeoutMs ?? R.DefaultTimeoutMs
        const view = await watcher.Await(queued.Approval!.Id, timeout, poll)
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
        const state = (Object.values(ApprovalState) as string[]).includes(approval.Status) ? approval.Status as ApprovalState : ApprovalState.Pending
        return new ApprovalView(approval.Id, state, approval.ActionId ?? requestedAction, approval.ExpiresAt, undefined, undefined, undefined)
    }

    private static Unknown(actionId: string, catalogue: ActionCatalogue): string
    {
        const R = ActRunner
        const area = actionId.split(R.IdSeparator)[1] ?? ''
        const matches = catalogue.Search(area).map(a => a.ActionId).slice(0, R.MaxSuggestions)
        const tail = matches.length > 0 ? R.DidYouMean + matches.join(', ') : R.NoMatches
        return R.UnknownAction + actionId + tail
    }
}
