/**
 * A caller mistake the `act` core refuses locally, before any console call: an unknown console or action, a missing /
 * extra / empty path param, or a body that is not JSON. The CLI maps it to the usage exit code. Its message never
 * echoes a request body (a body may carry a Sensitive value).
 */
export class ActUsageError extends Error
{
    public constructor(message: string)
    {
        super(message)
        this.name = ActUsageError.name
    }
}
