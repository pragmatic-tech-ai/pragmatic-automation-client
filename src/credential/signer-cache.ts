import type { IEcSigner } from '../crypto/ec-signer.js'
import type { KmsSettings } from './kms-settings.js'

/** Builds a signer from KMS settings. Production injects `KmsEcSigner.Create`; a test injects a fake. */
export type SignerFactory = (settings: KmsSettings) => Promise<IEcSigner>

/**
 * One `IEcSigner` per distinct KMS key, keyed by the key's full resource name (`KmsSettings.KeyName`). Console profiles
 * that share a key share one signer — and so one `getPublicKey` read — while a profile that names its own key gets its
 * own. The in-flight promise is cached (not just the resolved signer), so concurrent requests for the same key await a
 * single build; a build that rejects is evicted, so the next request retries rather than inheriting the failure.
 */
export class SignerCache
{
    private readonly signers = new Map<string, Promise<IEcSigner>>()

    public constructor(private readonly factory: SignerFactory)
    {
    }

    /** The signer for `settings`, built once per key resource name and reused thereafter. */
    public For(settings: KmsSettings): Promise<IEcSigner>
    {
        const key = settings.KeyName()
        const existing = this.signers.get(key)
        if (existing !== undefined)
        {
            return existing
        }
        const built = this.factory(settings).catch(error =>
        {
            this.signers.delete(key)
            throw error
        })
        this.signers.set(key, built)
        return built
    }
}
