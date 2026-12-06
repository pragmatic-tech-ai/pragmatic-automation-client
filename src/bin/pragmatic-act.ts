#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { ActConfig } from '../act/act-config.js'
import { ActRunner } from '../act/act-runner.js'
import { ActCli, type ActCliIo } from '../cli/act-cli.js'

/** The real IO: prints to the process streams, and reads bodies from stdin or a file as bytes. */
class ProcessIo implements ActCliIo
{
    public Stdout(text: string): void
    {
        process.stdout.write(text)
    }

    public Stderr(text: string): void
    {
        process.stderr.write(text)
    }

    public async ReadStdin(): Promise<Uint8Array>
    {
        const chunks: Buffer[] = []
        for await (const chunk of process.stdin)
        {
            chunks.push(chunk as Buffer)
        }
        return Buffer.concat(chunks)
    }

    public async ReadFile(path: string): Promise<Uint8Array>
    {
        return readFile(path)
    }
}

process.exitCode = await new ActCli(
    async configPath => ActRunner.Create(await ActConfig.Load(configPath)),
    new ProcessIo(),
    process.env,
    homedir()).Run(process.argv.slice(2))
