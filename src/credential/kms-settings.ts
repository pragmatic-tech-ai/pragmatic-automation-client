/**
 * Where the coordinator's signing key lives in GCP Cloud KMS and which service-account key file authorizes the call.
 * The key is an `EC_SIGN_P256_SHA256` asymmetric-sign key version in project `pragmatic-ops` (spec 2026-11-25 §8:
 * key ring `mvp-ops`, location `europe-west3`, key `coordinator-assertion`). `ServiceAccountKeyFile` is the explicit
 * `claude-admin` key path — never ADC, never `GOOGLE_APPLICATION_CREDENTIALS`.
 */
export class KmsSettings
{
    private static readonly Projects = 'projects'
    private static readonly Locations = 'locations'
    private static readonly KeyRings = 'keyRings'
    private static readonly CryptoKeys = 'cryptoKeys'
    private static readonly CryptoKeyVersions = 'cryptoKeyVersions'
    private static readonly Delimiter = '/'

    public constructor(
        public readonly Project: string,
        public readonly Location: string,
        public readonly KeyRing: string,
        public readonly CryptoKey: string,
        public readonly CryptoKeyVersion: string,
        public readonly ServiceAccountKeyFile: string)
    {
    }

    /** The full resource name `projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k>/cryptoKeyVersions/<v>`. */
    public KeyName(): string
    {
        const K = KmsSettings
        return [
            K.Projects, this.Project,
            K.Locations, this.Location,
            K.KeyRings, this.KeyRing,
            K.CryptoKeys, this.CryptoKey,
            K.CryptoKeyVersions, this.CryptoKeyVersion,
        ].join(K.Delimiter)
    }
}
