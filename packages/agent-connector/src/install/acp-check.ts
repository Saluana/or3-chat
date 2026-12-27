/** The test start: does this ACP program answer? It signs in to nothing and sends no prompt. */

import { JsonRpcStdioTransport } from '../adapters/acp/jsonrpc-stdio.ts';

export interface AcpHello {
    authMethods?: Array<{ id?: unknown }>;
}

export async function acpHello(options: {
    command: string;
    args: readonly string[];
    cwd: string;
    env: Record<string, string>;
    signal: AbortSignal;
    timeoutMs?: number;
}): Promise<AcpHello> {
    const transport = new JsonRpcStdioTransport({
        command: options.command,
        args: options.args,
        cwd: options.cwd,
        env: options.env,
    });
    try {
        await transport.start();
        const response = (await transport.request(
            'initialize',
            {
                protocolVersion: 1,
                clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
                clientInfo: { name: 'or3-agent-connector', version: '0.0.0' },
            },
            { timeoutMs: options.timeoutMs ?? 60_000, signal: options.signal },
        )) as (AcpHello & { protocolVersion?: unknown }) | null;
        if (response?.protocolVersion !== 1) throw new Error('unexpected protocol');
        return response;
    } finally {
        await transport.close();
    }
}
