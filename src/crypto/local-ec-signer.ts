import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { calculateJwkThumbprint, exportJWK, type JWK } from 'jose'
import type { IEcSigner } from './ec-signer.js'

/**
 * A software P-256 signer backed by a freshly generated node key, implementing `IEcSigner` over the same DER path as
 * the real KMS signer: it computes SHA-256 of the signing input and signs it (ECDSA, DER encoding). It exists so the
 * assertion minter and the whole-chain e2e can exercise the real signing path hermetically; it is not used in
 * production. The public JWK carries no private member, and its `kid` is the RFC 7638 thumbprint.
 */
export class LocalEcSigner implements IEcSigner
{
    private static readonly Curve = 'P-256'
    private static readonly KeyType = 'ec'
    private static readonly HashAlgorithm = 'sha256'
    private static readonly DerEncoding = 'der'
    private static readonly Alg = 'ES256'
    private static readonly Use = 'sig'

    private constructor(
        private readonly privateKey: KeyObject,
        public readonly PublicJwk: JWK,
        public readonly Kid: string)
    {
    }

    /** A signer with one fresh P-256 key, its public JWK (kty/crv/x/y + kid) and the thumbprint kid. */
    public static async Create(): Promise<LocalEcSigner>
    {
        const L = LocalEcSigner
        const pair = generateKeyPairSync(L.KeyType, { namedCurve: L.Curve })
        const jwk = await exportJWK(pair.publicKey)
        const kid = await calculateJwkThumbprint(jwk)
        const publicJwk: JWK = { ...jwk, kid, alg: L.Alg, use: L.Use }
        return new LocalEcSigner(pair.privateKey, publicJwk, kid)
    }

    public async Sign(signingInput: Uint8Array): Promise<Uint8Array>
    {
        const L = LocalEcSigner
        return sign(L.HashAlgorithm, signingInput, { key: this.privateKey, dsaEncoding: L.DerEncoding })
    }
}
