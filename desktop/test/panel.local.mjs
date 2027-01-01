// A disposable supervisor for the native WebKit tests. Never packaged.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { createServer } from 'node:https';
import { join } from 'node:path';

process.stdin.once('data', bytes => {
    const { key, directory, resume } = JSON.parse(bytes);
    if (!/^[a-f0-9]{64}$/.test(key) || !directory.startsWith('/private/tmp/')) process.exit(1);
    const scenario = readFileSync('scenario', 'utf8');
    const manifest = join(directory, 'server.json');
    const port = existsSync(manifest) ? Number(readFileSync(manifest, 'utf8')) : 0;
    const cert = readFileSync('test.crt');
    const server = createServer({ key: readFileSync('test.key'), cert }, (request, response) => {
        if (request.url === '/api/server-info') {
            if (scenario.includes('replaced')) {
                server.setSecureContext({ key: readFileSync('wrong.key'), cert: readFileSync('wrong.crt') });
                response.setHeader('Connection', 'close');
            }
            response.setHeader('Content-Type', 'application/json');
            response.end(JSON.stringify({ or3: true, appSignIn: true, accounts: true }));
        } else if (request.url === '/desktop/finish') {
            response.setHeader('Set-Cookie', '__Host-test=signed-in; Secure; HttpOnly; SameSite=Lax; Path=/');
            response.setHeader('Content-Type', 'text/html');
            response.end(`<script>
                (async () => {
                    const mac = window.__OR3_THIS_MAC__;
                    const grant = await mac.takeSignIn();
                    if (window.__OR3_DESKTOP__ || !mac.managedLocal ||
                        grant.code !== 'a'.repeat(43) || grant.verifier !== 'b'.repeat(43) ||
                        Object.keys(grant).length !== 2 || await mac.takeSignIn()) return;
                    location.replace('/ready');
                })();
            </script>`);
        } else if (request.url === '/ready' && request.headers.cookie === '__Host-test=signed-in') {
            response.setHeader('Content-Type', 'text/html');
            response.end('<title>Signed in</title>');
            writeFileSync('signed-in-cookie', '');
        } else {
            response.setHeader('Content-Type', 'text/html');
            response.end('<title>OR3</title>');
        }
    });
    server.listen(port, '127.0.0.1', () => {
        const { port } = server.address();
        writeFileSync(manifest, String(port));
        if (scenario.includes('cancel')) return;
        const certificate = new X509Certificate(scenario.includes('wrong') ? readFileSync('wrong.crt') : cert).raw.toString('base64');
        const grant = resume ? {} : { code: 'a'.repeat(43), verifier: 'b'.repeat(43) };
        process.stdout.write(JSON.stringify({ origin: 'https://127.0.0.1:' + port, ...grant, certificate }) + '\n');
    });
    process.stdin.once('end', () => {
        writeFileSync('stopped', '');
        process.exit(0);
    });
});
