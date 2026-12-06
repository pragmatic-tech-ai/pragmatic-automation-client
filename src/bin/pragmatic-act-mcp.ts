#!/usr/bin/env node
import { homedir } from 'node:os'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ActConfig, ActConfigError } from '../act/act-config.js'
import { ActRunner } from '../act/act-runner.js'
import { ExitCode } from '../cli/exit-code.js'
import { ActMcpServer } from '../mcp/act-mcp-server.js'

/**
 * The stdio MCP entry. stdout is the JSON-RPC channel owned by the transport, so this class never writes to it: a bad
 * or missing config is reported on stderr with the usage exit code, before the transport is ever connected.
 */
class McpBin
{
    private static readonly MissingConfigPrefix = 'act config '
    private static readonly MissingConfigSuffix = ' could not be read: '
    private static readonly Newline = '\n'

    public async Run(): Promise<void>
    {
        const B = McpBin
        const path = ActConfig.DefaultPath(process.env, homedir())
        let config: ActConfig
        try
        {
            config = await ActConfig.Load(path)
        }
        catch (err)
        {
            const message = err instanceof ActConfigError
                ? err.message
                : B.MissingConfigPrefix + path + B.MissingConfigSuffix + (err instanceof Error ? err.message : String(err))
            process.stderr.write(message + B.Newline)
            process.exitCode = ExitCode.Usage
            return
        }
        await new ActMcpServer(ActRunner.Create(config)).Start(new StdioServerTransport())
    }
}

await new McpBin().Run()
