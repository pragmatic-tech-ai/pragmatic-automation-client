import { RealmTokenClient } from './credential/realm-token-client.js'
import type { IEcSigner } from './crypto/ec-signer.js'
import type { ConsoleClient } from './console/console-client.js'
import type { InvokeResult } from './console/invoke-result.js'
import type { HttpResponse } from './http/http-response.js'
import type { IHttpTransport } from './http/http-transport.js'

/**
 * The credential/transport core, and the one home of the KMS identity and its tokens: acquire a realm service token
 * for the target resource (minting a fresh KMS-signed assertion as needed) and call the console route with it,
 * returning the console's structured result. It adds no ceiling or gate logic — enforcement is the server's (the
 * console's ceiling wall), and this client only relays the server's verdict (an Autonomous action executes; a None
 * action comes back a refused-and-pointed result; a Supervised one comes back queued). `Invoke` takes the body as
 * pre-serialised bytes and an optional approval id (the redeem header); `Get` is the plain read for the catalogue and
 * approval views. The `act` core, CLI and MCP adapter are thin faces over this.
 */
export class AutomationClient
{
    private readonly tokens: RealmTokenClient

    public constructor(
        signer: IEcSigner,
        clientId: string,
        issuer: string,
        tokenEndpoint: string,
        private readonly console: ConsoleClient,
        now: () => Date = () => new Date(),
        transport?: IHttpTransport)
    {
        this.tokens = new RealmTokenClient(signer, clientId, issuer, tokenEndpoint, now, transport)
    }

    /** Call `method path` on the console that owns `resource`, bearing a service token; relay `approvalId` on the redeem; return the result. */
    public async Invoke(resource: string, method: string, path: string, body?: Uint8Array, approvalId?: string): Promise<InvokeResult>
    {
        const token = await this.tokens.Acquire(resource)
        return this.console.Invoke(method, path, body, token, approvalId)
    }

    /** GET `path` on the console that owns `resource`, bearing a service token; return the parsed 2xx body (used for the catalogue and approval reads). */
    public async Get(resource: string, path: string): Promise<unknown>
    {
        const token = await this.tokens.Acquire(resource)
        return this.console.Get(path, token)
    }

    /** Call `method path` on the console that owns `resource`, bearing a service token, returning the raw status and
     *  parsed body (used by the group-approval surface, whose non-2xx statuses are structural). */
    public async Call(resource: string, method: string, path: string, body?: Uint8Array): Promise<HttpResponse>
    {
        const token = await this.tokens.Acquire(resource)
        return this.console.Call(method, path, body, token)
    }
}
