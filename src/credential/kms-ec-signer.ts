import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { JWT } from 'google-auth-library'
import { calculateJwkThumbprint, exportJWK, importSPKI, type JWK } from 'jose'
import type { IEcSigner } from '../crypto/ec-signer.js'
import { KmsSettings } from './kms-settings.js'

/** The minimum of a google-auth-library authorized client: an authenticated REST call returning the parsed body. */
export interface IGcpAuthClient
{
    request(options: { url: string; method: string; data?: unknown }): Promise<{ data: unknown }>
}

/** The EC public key and its RFC 7638 thumbprint kid, read once from KMS `getPublicKey`. */
interface KmsPublicKey
{
    Jwk: JWK
    Kid: string
}

/**
 * The real coordinator signer: a P-256 `IEcSigner` whose private key never leaves GCP Cloud KMS. `Sign` SHA-256s the
 * signing input and calls KMS `asymmetricSign` (EC_SIGN_P256_SHA256) with the digest, returning the DER signature KMS
 * produces; the key is only ever signed with, never exported. The public key (and its kid) is read once from
 * `getPublicKey` at `Create` and cached. The GCP call is authorized by a `JWT` client built from the explicit
 * `claude-admin` service-account key file (never ADC), billing its KMS quota to the key's own project (KMS uses
 * client-based quota: without it the call is charged to the service account's home project, which need not have KMS
 * enabled); the SA key, the access token and the signature are never logged. A GCP-auth or KMS failure throws — no unsigned or partial assertion is ever produced.
 */
export class KmsEcSigner implements IEcSigner
{
    private static readonly Endpoint = 'https://cloudkms.googleapis.com'
    private static readonly Scope = 'https://www.googleapis.com/auth/cloud-platform'
    private static readonly ApiVersion = 'v1'
    private static readonly PublicKeySuffix = '/publicKey'
    private static readonly SignSuffix = ':asymmetricSign'
    private static readonly PathSeparator = '/'
    private static readonly GetMethod = 'GET'
    private static readonly PostMethod = 'POST'
    private static readonly Alg = 'ES256'
    private static readonly Use = 'sig'
    private static readonly HashAlgorithm = 'sha256'
    private static readonly DigestEncoding = 'base64'
    private static readonly SignatureEncoding = 'base64'
    private static readonly KeyFileEncoding = 'utf8'
    private static readonly EmailField = 'client_email'
    private static readonly PrivateKeyField = 'private_key'
    private static readonly NoPem = 'KmsEcSigner: KMS getPublicKey returned no PEM'
    private static readonly NoSignature = 'KmsEcSigner: KMS asymmetricSign returned no signature'

    private constructor(
        private readonly settings: KmsSettings,
        private readonly authClient: IGcpAuthClient,
        private readonly endpoint: string,
        private readonly publicKey: KmsPublicKey)
    {
    }

    public get Kid(): string
    {
        return this.publicKey.Kid
    }

    public get PublicJwk(): JWK
    {
        return this.publicKey.Jwk
    }

    /** A signer bound to `settings`, with the public key fetched once from KMS. Inject `authClient`/`endpoint` in tests. */
    public static async Create(settings: KmsSettings, options?: { authClient?: IGcpAuthClient; endpoint?: string }): Promise<KmsEcSigner>
    {
        const S = KmsEcSigner
        const endpoint = options?.endpoint ?? S.Endpoint
        const authClient = options?.authClient ?? S.AuthClientFromKeyFile(settings)
        const publicKey = await S.FetchPublicKey(settings, authClient, endpoint)
        return new KmsEcSigner(settings, authClient, endpoint, publicKey)
    }

    public async Sign(signingInput: Uint8Array): Promise<Uint8Array>
    {
        const S = KmsEcSigner
        const digest = createHash(S.HashAlgorithm).update(signingInput).digest()
        const url = this.Url(S.SignSuffix)
        const response = await this.authClient.request({
            url,
            method: S.PostMethod,
            data: { digest: { sha256: digest.toString(S.DigestEncoding) } },
        })
        const signature = (response.data as { signature?: unknown }).signature
        if (typeof signature !== 'string' || signature.length === 0)
        {
            throw new Error(S.NoSignature)
        }
        return Buffer.from(signature, S.SignatureEncoding)
    }

    private static async FetchPublicKey(settings: KmsSettings, authClient: IGcpAuthClient, endpoint: string): Promise<KmsPublicKey>
    {
        const S = KmsEcSigner
        const url = S.Url(endpoint, settings, S.PublicKeySuffix)
        const response = await authClient.request({ url, method: S.GetMethod })
        const pem = (response.data as { pem?: unknown }).pem
        if (typeof pem !== 'string' || pem.length === 0)
        {
            throw new Error(S.NoPem)
        }
        const key = await importSPKI(pem, S.Alg)
        const exported = await exportJWK(key)
        const kid = await calculateJwkThumbprint(exported)
        return { Jwk: { ...exported, kid, alg: S.Alg, use: S.Use }, Kid: kid }
    }

    /** The `JWT` client of the explicit service-account key file, its quota project the key's project. */
    public static AuthClientFromKeyFile(settings: KmsSettings): JWT
    {
        const S = KmsEcSigner
        const raw = JSON.parse(readFileSync(settings.ServiceAccountKeyFile, S.KeyFileEncoding)) as Record<string, string>
        return new JWT({ email: raw[S.EmailField], key: raw[S.PrivateKeyField], scopes: [S.Scope], quotaProjectId: settings.Project })
    }

    private Url(suffix: string): string
    {
        return KmsEcSigner.Url(this.endpoint, this.settings, suffix)
    }

    private static Url(endpoint: string, settings: KmsSettings, suffix: string): string
    {
        const S = KmsEcSigner
        return endpoint + S.PathSeparator + S.ApiVersion + S.PathSeparator + settings.KeyName() + suffix
    }
}
