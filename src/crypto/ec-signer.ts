import type { JWK } from 'jose'

/**
 * A P-256 ECDSA signer whose private key is held somewhere that only signs (GCP Cloud KMS in production; a local node
 * key in tests) — never exported. `Sign` returns a DER ECDSA signature over `signingInput`; the signer owns the
 * SHA-256, since KMS `asymmetricSign` (EC_SIGN_P256_SHA256) is fed the digest and a local node key is fed the message,
 * and the two diverge at exactly that hashing step. `PublicJwk` is the public EC JWK offered to the realm (no private
 * member); `Kid` its RFC 7638 thumbprint, carried in the assertion header.
 */
export interface IEcSigner
{
    readonly Kid: string
    readonly PublicJwk: JWK
    Sign(signingInput: Uint8Array): Promise<Uint8Array>
}
