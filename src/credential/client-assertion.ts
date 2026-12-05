import { randomUUID } from 'node:crypto'
import { EcdsaSignature } from '../crypto/ecdsa-signature.js'
import type { IEcSigner } from '../crypto/ec-signer.js'

/**
 * Mints a service account's `private_key_jwt` client assertion (RFC 7523) for the realm token endpoint, and is the
 * shared JWS assembler over any `IEcSigner`: header `{ alg: ES256, kid, typ: JWT }`, claims
 * `{ iss = sub = clientId, aud = the realm issuer, iat, exp = iat + 60, jti }`; the signing input is handed to the
 * signer (which hashes + signs, DER), the DER converted to raw `r || s`, and the compact JWS assembled. The `jti` is
 * fresh per mint unless one is supplied, so no exchange re-sends a spent assertion (the realm rejects replays).
 */
export class ClientAssertion
{
    private static readonly Alg = 'ES256'
    private static readonly Typ = 'JWT'
    private static readonly AssertionLifetimeSeconds = 60
    private static readonly CoordinateBytes = 32
    private static readonly MsPerSecond = 1000
    private static readonly Separator = '.'
    private static readonly Utf8 = 'utf8'
    private static readonly Base64Url = 'base64url'
    private static readonly IssClaim = 'iss'
    private static readonly SubClaim = 'sub'
    private static readonly AudClaim = 'aud'
    private static readonly IatClaim = 'iat'
    private static readonly ExpClaim = 'exp'
    private static readonly JtiClaim = 'jti'
    private static readonly AlgHeader = 'alg'
    private static readonly KidHeader = 'kid'
    private static readonly TypHeader = 'typ'

    /** The compact `private_key_jwt` for `clientId`, addressed to `audience` (the realm issuer), signed by `signer`. */
    public static async Mint(signer: IEcSigner, clientId: string, audience: string, now: () => Date, jti?: string): Promise<string>
    {
        const C = ClientAssertion
        const iat = Math.floor(now().getTime() / C.MsPerSecond)
        const header = {
            [C.AlgHeader]: C.Alg,
            [C.KidHeader]: signer.Kid,
            [C.TypHeader]: C.Typ,
        }
        const payload = {
            [C.IssClaim]: clientId,
            [C.SubClaim]: clientId,
            [C.AudClaim]: audience,
            [C.IatClaim]: iat,
            [C.ExpClaim]: iat + C.AssertionLifetimeSeconds,
            [C.JtiClaim]: jti ?? randomUUID(),
        }
        const signingInput = C.Segment(header) + C.Separator + C.Segment(payload)
        const der = await signer.Sign(Buffer.from(signingInput, C.Utf8))
        const raw = EcdsaSignature.RawFromDer(der, C.CoordinateBytes)
        return signingInput + C.Separator + Buffer.from(raw).toString(C.Base64Url)
    }

    private static Segment(value: object): string
    {
        return Buffer.from(JSON.stringify(value), ClientAssertion.Utf8).toString(ClientAssertion.Base64Url)
    }
}
