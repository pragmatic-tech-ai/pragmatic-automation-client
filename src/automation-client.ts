import { RealmTokenClient } from './credential/realm-token-client.js'
import type { IEcSigner } from './crypto/ec-signer.js'
import type { ConsoleClient } from './console/console-client.js'
import type { InvokeResult } from './console/invoke-result.js'
import type { IHttpTransport } from './http/http-transport.js'

/**
 * The credential/transport core, and the one home of the KMS identity and its tokens: acquire a realm service token
 * for the target resource (minting a fresh KMS-signed assertion as needed) and call the console route with it,
 * returning the console's structured result. It adds no ceiling or gate logic — enforcement is the server's (the
 * console's ceiling wall), and this client only relays the server's verdict (an Autonomous action executes; a None
 * action comes back a refused-and-pointed result). The CLI and MCP adapter are thin faces over this core (later lanes).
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

    /** Call `method path` on the console that owns `resource`, bearing a service token for it; return the result. */
    public async Invoke(resource: string, method: string, path: string, body?: unknown): Promise<InvokeResult>
    {
        const token = await this.tokens.Acquire(resource)
        return this.console.Invoke(method, path, body, token)
    }
}
