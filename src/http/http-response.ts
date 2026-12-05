/** One HTTP answer: the status code and the parsed body (JSON when the response was JSON, else text, else undefined). */
export class HttpResponse
{
    public constructor(public readonly Status: number, public readonly Body: unknown)
    {
        Object.freeze(this)
    }
}
