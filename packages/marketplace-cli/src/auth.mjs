import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { credentialStore } from './credential-store.mjs';

const CLIENT_ID = 'or3-marketplace-cli';
const error = (code, message, nextCommand) => Object.assign(new Error(message), { code, nextCommand });
const cancelled = () => error('login-cancelled', 'Marketplace sign-in was cancelled.');
const malformed = () => error('invalid-response', 'The marketplace returned an invalid login response.');
const random = () => randomBytes(32).toString('base64url');
const digest = (value) => createHash('sha256').update(value).digest('base64url');

function validateOrigin(value) {
    let url;
    try { url = new URL(value); } catch { /* report a safe error below */ }
    if (!url || url.origin !== value || !(url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
        throw error('invalid-origin', 'Choose an HTTPS marketplace origin or a local loopback server.');
    }
}

async function oauth(origin, endpoint, params, timeout = 30_000) {
    const body = { ...params, client_id: CLIENT_ID };
    const token = endpoint === 'token';
    let response, data;
    try {
        response = await fetch(origin + '/api/v1/oauth/' + endpoint, {
            method: 'POST', redirect: 'error',
            headers: { 'content-type': token ? 'application/x-www-form-urlencoded' : 'application/json' },
            body: token ? new URLSearchParams(body) : JSON.stringify(body),
            signal: AbortSignal.timeout(timeout),
        });
        data = await response.json().catch(() => null);
    } catch {
        throw error('login-unavailable', 'Could not reach the marketplace login service. Check your connection and try again.');
    }
    if (response.ok) return data;
    // Never print a server response containing OAuth inputs, even on failures.
    const code = data?.data?.error?.code ?? data?.error?.code ?? data?.error ?? data?.statusMessage;
    if (code === 'access_denied') throw cancelled();
    if (code === 'expired_token') throw error('login-expired', 'The device code expired. Start sign-in again.');
    if (['authorization_pending', 'slow_down', 'invalid_grant'].includes(code)) {
        throw error(code, 'The marketplace could not complete this login.');
    }
    if (code === 'rate_limited' || response.status === 429) {
        throw error('login-rate-limited', 'Too many sign-in attempts. Try again later.');
    }
    throw error('login-unavailable', 'The marketplace login service could not complete this request.');
}

function callbackListener(state) {
    let finish;
    const callback = new Promise((resolve) => { finish = resolve; });
    const server = createServer((request, response) => {
        const reply = (status, message) => response.writeHead(status, {
            'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store',
            'referrer-policy': 'no-referrer', connection: 'close',
        }).end(message);
        if (request.method !== 'GET' || !request.url?.startsWith('/callback?') ||
            request.headers.host !== '127.0.0.1:' + server.address()?.port) {
            return reply(404, 'Unknown callback.');
        }
        const params = new URLSearchParams(request.url.slice('/callback?'.length));
        if (params.getAll('state').length !== 1 || params.get('state') !== state) {
            return reply(400, 'Invalid sign-in state. Return to your terminal.');
        }
        if (params.get('error') === 'access_denied') {
            reply(200, 'Marketplace sign-in cancelled. You may close this tab.');
            finish(null);
            return;
        }
        const code = params.get('code');
        if (params.has('error') || params.getAll('code').length !== 1 || !/^or3_ac_[\w-]{1,128}$/.test(code)) {
            return reply(400, 'Invalid callback. Return to your terminal.');
        }
        reply(200, 'Return to your terminal to check Marketplace sign-in. You may close this tab.');
        finish(code);
    });
    return {
        callback,
        async listen() {
            try {
                await new Promise((resolve, reject) => {
                    server.once('error', reject);
                    server.listen(0, '127.0.0.1', resolve);
                });
            } catch {
                throw error('login-loopback-unavailable', 'Could not open the local callback. Use login --device instead.');
            }
            return 'http://127.0.0.1:' + server.address().port + '/callback';
        },
        close() {
            server.close();
            server.closeAllConnections?.();
        },
    };
}

async function browserLogin(origin, openBrowser) {
    const state = random();
    const verifier = random();
    const listener = callbackListener(state);
    const redirect = await listener.listen();
    let timer;
    try {
        const grant = await oauth(origin, 'authorize', {
            response_type: 'code', redirect_uri: redirect, state,
            code_challenge: digest(verifier), code_challenge_method: 'S256',
        });
        if (typeof grant?.id !== 'string' || !/^coa_[\w-]{1,128}$/.test(grant.id)) throw malformed();
        openBrowser(origin + '/oauth/authorize?request=' + grant.id);
        const code = await Promise.race([
            listener.callback,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(error('login-expired', 'Sign-in timed out after five minutes.')), 300_000);
            }),
        ]);
        if (!code) throw cancelled();
        return oauth(origin, 'token', {
            grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier,
        });
    } finally {
        clearTimeout(timer);
        listener.close();
    }
}

async function deviceLogin(origin, progress) {
    const grant = await oauth(origin, 'device/code', {});
    if (typeof grant?.device_code !== 'string' || !/^or3_dc_[\w-]{1,128}$/.test(grant.device_code) ||
        typeof grant.user_code !== 'string' || !/^[A-Z0-9-]{8,32}$/.test(grant.user_code) || grant.verification_uri !== origin + '/device' ||
        !Number.isSafeInteger(grant.expires_in) || grant.expires_in < 1) throw malformed();
    const seconds = Math.min(900, grant.expires_in);
    const deadline = Date.now() + seconds * 1_000;
    // Only the short-lived display code belongs in the terminal. Build the
    // link locally, never trusting a provider-supplied redirect destination.
    progress('Open ' + origin + '/device?code=' + grant.user_code);
    progress('Confirm code ' + grant.user_code + ' (expires in ' + seconds + ' seconds).');
    let interval = Number.isSafeInteger(grant.interval) && grant.interval > 0 ? grant.interval * 1_000 : 5_000;
    while (Date.now() < deadline) {
        await delay(Math.min(interval, Math.max(0, deadline - Date.now())));
        const left = deadline - Date.now();
        if (left <= 0) break;
        try {
            return await oauth(origin, 'token', {
                grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: grant.device_code,
            }, Math.min(30_000, left));
        } catch (cause) {
            if (cause.code === 'slow_down') interval += 5_000;
            else if (cause.code !== 'authorization_pending') throw cause;
        }
    }
    throw error('login-expired', 'The device code expired. Start sign-in again.');
}

function isTokenPair(session) {
    return typeof session?.accessToken === 'string' && /^or3_at_[\w-]{1,128}$/.test(session.accessToken) &&
        typeof session.refreshToken === 'string' && /^or3_rt_[\w-]{1,128}$/.test(session.refreshToken) &&
        Number.isFinite(session.expiresAt);
}

function credentials(token, sessionId) {
    const next = {
        accessToken: token?.access_token, refreshToken: token?.refresh_token,
        expiresAt: Date.now() + token?.expires_in * 1_000, sessionId,
    };
    if (token?.token_type !== 'Bearer' || !Number.isSafeInteger(token.expires_in) ||
        token.expires_in <= 0 || !isTokenPair(next)) throw malformed();
    return next;
}

// Older private files have no session ID. Give them a stable generation on
// their first rotation so an in-flight upload cannot switch accounts unnoticed.
function generation(session) {
    return isTokenPair(session) ? session.sessionId || digest(session.refreshToken) : null;
}

export function createAuth({
    origin, device = false, noBrowser = false, nonInteractive = !process.stdin.isTTY,
    credentialStore: mode, progress = (line) => process.stderr.write(line + '\n'),
}, { secrets } = {}) {
    validateOrigin(origin);
    const store = credentialStore(origin, mode, secrets);
    const signIn = 'or3-marketplace login --device --origin ' + origin;
    const required = () => error('login-required', 'Sign in to ' + origin + ' to continue.', signIn);
    const changed = () => error('login-changed', 'The CLI account changed during this command. Check whoami and try again.');
    let active;

    function openBrowser(url) {
        const target = new URL(url);
        if (target.origin !== origin || target.username || target.password) throw malformed();
        progress('Open ' + target.href);
        if (noBrowser || nonInteractive || device) return;
        const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32.exe' : 'xdg-open';
        const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', target.href] : [target.href];
        const child = spawn(command, args, { detached: true, stdio: 'ignore' });
        child.on('error', () => progress('Could not open your browser automatically. Use the link above.'));
        child.unref();
    }

    async function authorization() {
        return store(async ({ session, save, clear, hidden }) => {
            if (hidden) throw error('credential-store-mismatch',
                'A previous system login is inactive. Sign in again to choose the account.',
                'or3-marketplace login --credential-store system --switch --origin ' + origin);
            const id = generation(session);
            if (!id) throw required();
            if (active && active !== id) throw changed();
            active = id;
            if (Date.now() < session.expiresAt - 30_000) return 'Bearer ' + session.accessToken;
            let token;
            try {
                token = await oauth(origin, 'token', { grant_type: 'refresh_token', refresh_token: session.refreshToken });
            } catch (cause) {
                if (cause.code !== 'invalid_grant') throw cause;
                await clear();
                throw required();
            }
            const rotated = credentials(token, id);
            await save(rotated);
            return 'Bearer ' + rotated.accessToken;
        });
    }

    async function revoke(session) {
        if (isTokenPair(session)) await oauth(origin, 'revoke', { refresh_token: session.refreshToken });
    }

    async function login({ force = false } = {}) {
        if (!force) {
            try { await authorization(); return; }
            catch (cause) { if (cause.code !== 'login-required') throw cause; }
        }
        if (nonInteractive && !device && !noBrowser) throw required();
        // Do not hold a refresh lock while waiting for human approval.
        const previous = await store(({ session }) => generation(session));
        const token = device ? await deviceLogin(origin, progress) : await browserLogin(origin, openBrowser);
        const next = credentials(token, random());
        try {
            await store(async ({ session, save }) => {
                if (generation(session) !== previous) throw changed();
                await save(next);
                active = next.sessionId;
                if (session?.refreshToken !== next.refreshToken) {
                    try { await revoke(session); }
                    catch { progress('Could not revoke the old login. Revoke it in Account settings.'); }
                }
            });
        } catch (cause) {
            await revoke(next).catch(() => {});
            throw cause;
        }
    }

    async function logout() {
        return store(async ({ session, clear, present, file }) => {
            if (!present) return;
            try {
                if (!isTokenPair(session)) throw malformed();
                await revoke(session);
            }
            catch {
                throw error('logout-unconfirmed', 'Local login cleared. Could not confirm revocation. Check Account settings.');
            } finally {
                await clear();
                active = null;
                if (file) progress('File login cleared. To use the system store, run or3-marketplace login --credential-store system --switch --origin ' + origin);
            }
        });
    }

    return { login, logout, authorization, openBrowser };
}
