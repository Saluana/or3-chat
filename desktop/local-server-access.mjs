// Short-lived helper for authenticated native actions. The secret input and
// result use private pipes. No arguments, environment variables or disk files.
import { localCredentials } from './local-server-identity.mjs';

try {
    if (process.stdin.isTTY || process.stdout.isTTY) throw Error();
    let input = '';
    for await (const chunk of process.stdin) {
        input += chunk;
        if (input.length > 1024) throw Error();
        if (input.includes('\n')) break;
    }
    const { action, key } = JSON.parse(input);
    if (action !== 'admin' && action !== 'credentials') throw Error();
    process.stdout.write(JSON.stringify(localCredentials(key, action === 'admin')) + '\n');
} catch {
    process.exitCode = 1;
}
