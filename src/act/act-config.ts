import { readFile } from 'node:fs/promises'
import { join, win32 as pathWin32, posix as pathPosix } from 'node:path'
import { KmsSettings } from '../credential/kms-settings.js'

/** The action-id prefix of a console that exposes an automation endpoint. `cabinet` is catalogue-only (no prefix here). */
export enum ConsoleKind
{
    Platform = 'platform',
    Tenant = 'tenant',
    Ledger = 'ledger',
}

/** A config error that names the offending JSON path; the CLI maps it to the usage exit code. */
export class ActConfigError extends Error
{
    public constructor(message: string)
    {
        super(message)
        this.name = ActConfigError.name
    }
}

/**
 * One addressable console: the config key (`Name`) the CLI uses, its action-id `Kind`, the automation `BaseUrl`, the
 * realm token `Resource` (audience), the realm `Issuer` and `ClientId` the service account authenticates as, and the
 * human `ConsoleUrl` the owner is pointed at. There may be several tenant consoles, each with its own realm. An
 * optional `Kms` names a signing key of this profile's own (for a service account whose public key is a different KMS
 * key than the coordinator's); when absent, the profile signs with the config's top-level `Kms` key.
 */
export class ConsoleProfile
{
    /** Where platform-admin and ledger mount their automation surface (actions, approvals). */
    private static readonly ApiAutomationPrefix = '/api/automation'
    /** Where tenant-admin mounts it: under its own `/tenant-api` (its `/api/*` is the SPA fallback, not JSON). */
    private static readonly TenantAutomationPrefix = '/tenant-api/automation'

    public constructor(
        public readonly Name: string,
        public readonly Kind: ConsoleKind,
        public readonly BaseUrl: string,
        public readonly Resource: string,
        public readonly Issuer: string,
        public readonly ClientId: string,
        public readonly ConsoleUrl: string,
        public readonly Kms?: KmsSettings)
    {
        Object.freeze(this)
    }

    /** The path the console mounts its automation surface under (`<prefix>/actions`, `<prefix>/approvals[/<id>]`). */
    public get AutomationPrefix(): string
    {
        return this.Kind === ConsoleKind.Tenant ? ConsoleProfile.TenantAutomationPrefix : ConsoleProfile.ApiAutomationPrefix
    }
}

/**
 * The coordinator's `act` configuration: where the default KMS signing key lives (a path to the SA key file, never a
 * secret itself) and the consoles in scope. A console may carry its own optional `kms` block (same shape as the
 * top-level one) to sign with a key of its own. Parsed strictly — an unknown or missing member, a bad kind, a
 * non-https url (loopback http aside, for the test fakes), a relative key path, or a console name outside the slug
 * pattern is refused with an `ActConfigError` naming the JSON path. The file holds no secret.
 */
export class ActConfig
{
    private static readonly KmsField = 'kms'
    private static readonly ConsolesField = 'consoles'
    private static readonly KmsProject = 'project'
    private static readonly KmsLocation = 'location'
    private static readonly KmsKeyRing = 'keyRing'
    private static readonly KmsCryptoKey = 'cryptoKey'
    private static readonly KmsCryptoKeyVersion = 'cryptoKeyVersion'
    private static readonly KmsKeyFile = 'serviceAccountKeyFile'
    private static readonly ProfileKind = 'kind'
    private static readonly ProfileBaseUrl = 'baseUrl'
    private static readonly ProfileResource = 'resource'
    private static readonly ProfileIssuer = 'issuer'
    private static readonly ProfileClientId = 'clientId'
    private static readonly ProfileConsoleUrl = 'consoleUrl'
    private static readonly ProfileKms = 'kms'
    private static readonly EnvVar = 'PRAGMATIC_ACT_CONFIG'
    private static readonly HomeConfigDir = '.pragmatic'
    private static readonly HomeConfigFile = 'act.json'
    private static readonly NamePattern = /^[a-z0-9][a-z0-9-]{0,62}$/
    private static readonly HttpsProtocol = 'https:'
    private static readonly HttpProtocol = 'http:'
    private static readonly LoopbackHosts: readonly string[] = ['127.0.0.1', 'localhost']
    private static readonly KmsMembers: readonly string[] = ['project', 'location', 'keyRing', 'cryptoKey', 'cryptoKeyVersion', 'serviceAccountKeyFile']
    private static readonly ProfileMembers: readonly string[] = ['kind', 'baseUrl', 'resource', 'issuer', 'clientId', 'consoleUrl']
    private static readonly OptionalProfileMembers: readonly string[] = ['kms']
    private static readonly TopMembers: readonly string[] = ['kms', 'consoles']
    private static readonly KeyFileEncoding = 'utf8'
    private static readonly MessagePrefix = 'act config '
    private static readonly RootLabel = '(root)'
    private static readonly PathDetailSeparator = ' '
    private static readonly SourceSeparator = ': '

    public constructor(
        public readonly Kms: KmsSettings,
        public readonly Consoles: ReadonlyMap<string, ConsoleProfile>)
    {
        Object.freeze(this)
    }

    /** The config path: `PRAGMATIC_ACT_CONFIG` when set, else `<home>/.pragmatic/act.json`. */
    public static DefaultPath(env: Record<string, string | undefined>, home: string): string
    {
        const A = ActConfig
        const override = env[A.EnvVar]
        if (override !== undefined && override.length > 0)
        {
            return override
        }
        return join(home, A.HomeConfigDir, A.HomeConfigFile)
    }

    /** Read and parse the config file at `path`. */
    public static async Load(path: string): Promise<ActConfig>
    {
        const A = ActConfig
        const raw = await readFile(path, A.KeyFileEncoding)
        let json: unknown
        try
        {
            json = JSON.parse(raw)
        }
        catch
        {
            throw new ActConfigError(A.Message(path, '', 'is not valid JSON'))
        }
        return A.Parse(json, path)
    }

    /** Parse and validate a config document read from `sourcePath` (named in every error). */
    public static Parse(json: unknown, sourcePath: string): ActConfig
    {
        const A = ActConfig
        const root = A.Object(json, sourcePath, '')
        A.AssertMembers(root, A.TopMembers, sourcePath, '')
        const kms = A.ParseKms(A.Object(root[A.KmsField], sourcePath, A.KmsField), sourcePath, A.KmsField)
        const consoles = A.ParseConsoles(A.Object(root[A.ConsolesField], sourcePath, A.ConsolesField), sourcePath)
        return new ActConfig(kms, consoles)
    }

    private static ParseKms(kms: Record<string, unknown>, sourcePath: string, base: string): KmsSettings
    {
        const A = ActConfig
        A.AssertMembers(kms, A.KmsMembers, sourcePath, base)
        const keyFile = A.String(kms[A.KmsKeyFile], sourcePath, base + '.' + A.KmsKeyFile)
        if (!pathWin32.isAbsolute(keyFile) && !pathPosix.isAbsolute(keyFile))
        {
            throw new ActConfigError(A.Message(sourcePath, base + '.' + A.KmsKeyFile, 'must be an absolute path'))
        }
        return new KmsSettings(
            A.String(kms[A.KmsProject], sourcePath, base + '.' + A.KmsProject),
            A.String(kms[A.KmsLocation], sourcePath, base + '.' + A.KmsLocation),
            A.String(kms[A.KmsKeyRing], sourcePath, base + '.' + A.KmsKeyRing),
            A.String(kms[A.KmsCryptoKey], sourcePath, base + '.' + A.KmsCryptoKey),
            A.String(kms[A.KmsCryptoKeyVersion], sourcePath, base + '.' + A.KmsCryptoKeyVersion),
            keyFile)
    }

    private static ParseConsoles(consoles: Record<string, unknown>, sourcePath: string): ReadonlyMap<string, ConsoleProfile>
    {
        const A = ActConfig
        const map = new Map<string, ConsoleProfile>()
        for (const name of Object.keys(consoles))
        {
            if (!A.NamePattern.test(name))
            {
                throw new ActConfigError(A.Message(sourcePath, A.ConsolesField + '.' + name, 'is not a valid console name (^[a-z0-9][a-z0-9-]{0,62}$)'))
            }
            map.set(name, A.ParseProfile(name, consoles[name], sourcePath))
        }
        return map
    }

    private static ParseProfile(name: string, value: unknown, sourcePath: string): ConsoleProfile
    {
        const A = ActConfig
        const base = A.ConsolesField + '.' + name
        const profile = A.Object(value, sourcePath, base)
        A.AssertMembers(profile, A.ProfileMembers, sourcePath, base, A.OptionalProfileMembers)
        const kindValue = A.String(profile[A.ProfileKind], sourcePath, base + '.' + A.ProfileKind)
        const kind = (Object.values(ConsoleKind) as string[]).includes(kindValue) ? kindValue as ConsoleKind : undefined
        if (kind === undefined)
        {
            throw new ActConfigError(A.Message(sourcePath, base + '.' + A.ProfileKind, 'must be one of ' + Object.values(ConsoleKind).join(', ')))
        }
        const baseUrl = A.String(profile[A.ProfileBaseUrl], sourcePath, base + '.' + A.ProfileBaseUrl)
        const issuer = A.String(profile[A.ProfileIssuer], sourcePath, base + '.' + A.ProfileIssuer)
        const consoleUrl = A.String(profile[A.ProfileConsoleUrl], sourcePath, base + '.' + A.ProfileConsoleUrl)
        A.AssertHttps(baseUrl, sourcePath, base + '.' + A.ProfileBaseUrl)
        A.AssertHttps(issuer, sourcePath, base + '.' + A.ProfileIssuer)
        A.AssertHttps(consoleUrl, sourcePath, base + '.' + A.ProfileConsoleUrl)
        const kmsPath = base + '.' + A.ProfileKms
        const kms = A.ProfileKms in profile ? A.ParseKms(A.Object(profile[A.ProfileKms], sourcePath, kmsPath), sourcePath, kmsPath) : undefined
        return new ConsoleProfile(
            name,
            kind,
            baseUrl,
            A.String(profile[A.ProfileResource], sourcePath, base + '.' + A.ProfileResource),
            issuer,
            A.String(profile[A.ProfileClientId], sourcePath, base + '.' + A.ProfileClientId),
            consoleUrl,
            kms)
    }

    private static AssertMembers(value: Record<string, unknown>, members: readonly string[], sourcePath: string, path: string, optional: readonly string[] = []): void
    {
        const A = ActConfig
        for (const key of Object.keys(value))
        {
            if (!members.includes(key) && !optional.includes(key))
            {
                throw new ActConfigError(A.Message(sourcePath, A.Join(path, key), 'is not a known member'))
            }
        }
        for (const member of members)
        {
            if (!(member in value))
            {
                throw new ActConfigError(A.Message(sourcePath, A.Join(path, member), 'is missing'))
            }
        }
    }

    private static AssertHttps(url: string, sourcePath: string, path: string): void
    {
        const A = ActConfig
        let parsed: URL
        try
        {
            parsed = new URL(url)
        }
        catch
        {
            throw new ActConfigError(A.Message(sourcePath, path, 'is not a valid URL'))
        }
        if (parsed.protocol === A.HttpsProtocol)
        {
            return
        }
        if (parsed.protocol === A.HttpProtocol && A.LoopbackHosts.includes(parsed.hostname))
        {
            return
        }
        throw new ActConfigError(A.Message(sourcePath, path, 'must be https (loopback http is allowed)'))
    }

    private static Object(value: unknown, sourcePath: string, path: string): Record<string, unknown>
    {
        const A = ActConfig
        if (value === null || typeof value !== 'object' || Array.isArray(value))
        {
            throw new ActConfigError(A.Message(sourcePath, path, 'must be an object'))
        }
        return value as Record<string, unknown>
    }

    private static String(value: unknown, sourcePath: string, path: string): string
    {
        const A = ActConfig
        if (typeof value !== 'string' || value.length === 0)
        {
            throw new ActConfigError(A.Message(sourcePath, path, 'must be a non-empty string'))
        }
        return value
    }

    private static Join(path: string, key: string): string
    {
        return path.length === 0 ? key : path + '.' + key
    }

    private static Message(sourcePath: string, path: string, detail: string): string
    {
        const A = ActConfig
        const where = path.length === 0 ? A.RootLabel : path
        return A.MessagePrefix + sourcePath + A.SourceSeparator + where + A.PathDetailSeparator + detail
    }
}
