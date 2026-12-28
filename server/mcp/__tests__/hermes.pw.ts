/**
 * A real Hermes, with a real model, as the cloud agent. It costs a little money, so it only runs when asked:
 * `OR3_HERMES_MODEL=gpt-6-luna bun server/mcp/__tests__/journey.ts --hermes`.
 *
 * It uses the installed Hermes and its settings from a copy in a temporary home. Your own Hermes, its memory and its
 * chats are not touched. The API key goes to that one process and is never printed. The model only gets OR3's two tools.
 */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, copyFile, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, expect, type Page } from '@playwright/test';
import { registerConnectorOwner } from '../../../tests/e2e/fixtures/connectors-cloud-owner';
import { cloudInvitation, cloudAgentsState, cloudTurnsPage } from '../../../shared/mcp/cloud-agents';

const model = process.env.OR3_HERMES_MODEL!;
const out = resolve('test-results/or3-mcp-hermes');
/** What OR3's setup screen tells a person to give their agent (CloudAgentSetup.vue). */
const REQUEST = 'Use the OR3 connector: call inbox_read, answer the message you get, then send your answer with inbox_reply and the same request ID.';
const MOST_RUNS = 20;

async function startHermes(origin: string) {
    const real = join(homedir(), '.hermes');
    const home = await mkdtemp(join(tmpdir(), 'or3-hermes-'));
    await copyFile(join(real, 'config.yaml'), join(home, 'config.yaml'));
    const callback = new URL(process.env.OR3_MCP_REDIRECT_URI!);
    const config = await readFile(join(home, 'config.yaml'), 'utf8');
    if (/^mcp_servers:/m.test(config)) throw Error('This Hermes already has MCP servers. Give the test one without.');
    await appendFile(join(home, 'config.yaml'), [
        '', 'mcp_servers:', '  or3:', `    url: ${origin}/api/mcp`, '    auth: oauth', '    oauth:',
        '      client_id: fixture', `      redirect_port: ${callback.port}`, '',
    ].join('\n'));
    const key = /^OPENAI_API_KEY=["']?([^"'\s]+)/m.exec(await readFile(join(real, '.env'), 'utf8'))?.[1];
    if (!key) throw Error('No OpenAI key in Hermes');
    const environment = {
        PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LANG: 'en_US.UTF-8',
        HERMES_HOME: home, OPENAI_API_KEY: key,
        // Prints the sign-in address instead of opening somebody's browser.
        SSH_CLIENT: 'test',
    };
    const hermes = join(homedir(), '.local/bin/hermes');
    const running = new Set<ReturnType<typeof spawn>>();
    function run(command: string, args: string[]) {
        const child = spawn(command, args, { env: environment, cwd: home, detached: true });
        running.add(child);
        let text = '';
        const add = (part: Buffer) => { text += part; };
        child.stdout.on('data', add);
        child.stderr.on('data', add);
        const done = once(child, 'exit').then(([code]) => { running.delete(child); return code as number | null; });
        return { child, done, text: () => text.replaceAll(key!, '[key]') };
    }
    const routineKey = randomBytes(24).toString('hex');
    const logs: string[] = [];
    let runs = 0;
    let working: Promise<unknown> = Promise.resolve();
    const wake = createServer((req, res) => {
        if (req.method !== 'POST' || req.url !== '/wake' || req.headers.authorization !== 'Bearer ' + routineKey) return res.writeHead(404).end();
        res.writeHead(200).end();
        working = working.then(answer);
    });
    async function answer() {
        if (++runs > MOST_RUNS) throw Error('Too many runs');
        // The first run chooses the model and the tools, and the chat keeps both.
        const { done, text } = run(hermes, ['chat', '-Q', '-q', REQUEST, '--run-budget', '120', ...(runs > 1 ? ['--resume', 'latest']
            : ['-m', model, '--provider', 'openai-api', '-t', 'or3', '--max-turns', '8', '--reasoning', 'low'])]);
        const code = await done;
        logs.push(`Run ${runs}, exit ${code}\n${text()}`);
        await writeFile(join(out, 'hermes.log'), logs.join('\n\n'));
        return code;
    }
    return {
        routineUrl: process.env.OR3_MCP_FIXTURE_ROUTINE!, routineKey, answer,
        idle: () => working,
        /** Hermes' own sign-in, as in a terminal. */
        async signIn() {
            const { child, done, text } = run('/usr/bin/expect', ['-c',
                `set timeout 200; set stty_init "cols 4000"; spawn -noecho ${hermes} mcp login or3; expect eof; exit [lindex [wait] 3]`]);
            await expect.poll(() => /https?:\/\/\S+\/auth\?\S+/.exec(text())?.[0], { timeout: 60_000, message: 'sign-in address' }).toBeTruthy()
                .catch(error => { child.kill(); throw Error(text().slice(-2000) || String(error)); });
            return { address: /https?:\/\/\S+\/auth\?\S+/.exec(text())![0], done: done.then(code => ({ code, text: text() })) };
        },
        async listen() {
            wake.listen(Number(callback.port), '127.0.0.1');
            await once(wake, 'listening');
        },
        /** As if a quarter of an hour had passed: the next call has to renew its access. */
        async expireAccess() {
            const folder = join(home, 'mcp-tokens');
            const file = join(folder, (await readdir(folder)).find(name => name === 'or3.json')!);
            const saved = JSON.parse(await readFile(file, 'utf8')) as { access_token: string; expires_at?: number };
            await writeFile(file, JSON.stringify({ ...saved, expires_at: Date.now() / 1000 - 60 }));
            return async () => (JSON.parse(await readFile(file, 'utf8')) as { access_token: string }).access_token !== saved.access_token;
        },
        usage() {
            const db = new DatabaseSync(join(home, 'state.db'), { readOnly: true });
            try { return db.prepare('SELECT * FROM sessions').all().map(row => Object.fromEntries(Object.entries(row)
                .filter(([name]) => /token|cost|model$/.test(name)))); } finally { db.close(); }
        },
        /** What the model asked OR3's tools to do, and what they said. */
        calls() {
            const db = new DatabaseSync(join(home, 'state.db'), { readOnly: true });
            try { return db.prepare("SELECT role, tool_calls, content FROM messages WHERE role='tool' OR tool_calls IS NOT NULL ORDER BY id").all(); } finally { db.close(); }
        },
        async close() {
            for (const child of running) if (child.pid) try { process.kill(-child.pid, 'SIGTERM'); } catch { /* It ended. */ }
            wake.close();
            wake.closeAllConnections();
            // On a Mac, Hermes also starts a background helper for this home, which would put its files back.
            if (process.platform === 'darwin') {
                const launchctl = (...args: string[]) => spawnSync('launchctl', args, { encoding: 'utf8' }).stdout;
                const mine = `/${basename(home)}/logs/`;
                for (const [job] of launchctl('list').matchAll(/com\.nousresearch\.hermes\.runtime\.\w+/g)) {
                    const name = `gui/${process.getuid!()}/${job}`;
                    if (/^\s*path = (.*)$/m.exec(launchctl('print', name))?.[1]?.includes(mine)) launchctl('bootout', name);
                }
            }
            await rm(home, { recursive: true, force: true, maxRetries: 5 });
        },
    };
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

test('a real Hermes signs in, answers, remembers, renews its access and is shut out', async ({ page, baseURL }) => {
    test.setTimeout(900_000);
    await mkdir(out, { recursive: true });
    const origin = baseURL!;
    const hermes = await startHermes(origin);
    try {
        await registerConnectorOwner(page, origin);
        const headers = { origin, 'x-or3-cloud-intent': 'mutation', 'x-or3-agents-intent': 'link' };
        const api = '/api/agents/cloud';
        const post = async (path: string, data: object) => {
            const response = await page.request.post(api + path, { headers, data });
            expect(response.ok(), path + ' ' + response.status()).toBe(true);
            return response.json() as Promise<unknown>;
        };
        const invite = cloudInvitation.parse(await post('', { name: 'Hermes', provider: 'grok' }));
        const path = '/' + invite.agent.id;

        const login = await hermes.signIn();
        await page.goto(login.address);
        await page.getByLabel('Code from OR3').fill(invite.code);
        await button(page, 'Continue').click();
        const challenge = (await page.locator('.consent__challenge').innerText()).replace(/\D/g, '');
        await button(page, 'Continue').click();
        await post(path + '/confirm', { challenge });
        const signedIn = await login.done;
        await writeFile(join(out, 'login.log'), signedIn.text.replace(/(code|state|code_challenge)=[^&\s]+/g, '$1=[hidden]'));
        expect(signedIn.code, signedIn.text.slice(-1500)).toBe(0);
        await hermes.listen();
        expect((await page.request.put(api + path + '/routine', { headers, data: { url: hermes.routineUrl, key: hermes.routineKey } })).ok()).toBe(true);
        const status = async () => cloudAgentsState.parse(await (await page.request.get(api)).json()).agents.find(({ id }) => id === invite.agent.id)?.status;
        await expect.poll(status, { timeout: 150_000, message: 'the test answer' }).toBe('active');

        await page.goto('/chat');
        await button(page, 'Dismiss welcome').click({ timeout: 8000 }).catch(() => undefined);
        await button(page, 'Dashboard').click();
        const panel = page.getByRole('dialog').filter({ has: button(page, 'Close dashboard') });
        await button(page, 'Settings').last().click();
        await panel.getByRole('button', { name: /^Experimental/ }).click();
        await panel.getByRole('switch', { name: 'Agents (Experimental)' }).click();
        await button(page, 'Close dashboard').click();
        await button(page, 'Agents').first().click();
        await page.locator('[data-cloud-agent] .cloud-row__open').click();
        await expect(page.getByText('Message Hermes', { exact: true })).toBeVisible();
        const box = page.getByRole('textbox', { name: 'Message input' });
        const turns = async () => cloudTurnsPage.parse(await (await page.request.get(api + path + '/turns')).json()).turns;
        const report: { asked: string; answered: string; seconds: number }[] = [];
        async function ask(text: string) {
            const before = (await turns()).length;
            const start = Date.now();
            await box.fill(text);
            await box.press('Enter');
            await expect.poll(async () => (await turns()).length).toBe(before + 1);
            await expect(page.locator('.cloud-line[data-waiting]')).toBeVisible();
            await expect.poll(async () => (await turns()).at(-1)?.reply?.text, { timeout: 150_000, message: text }).toBeTruthy()
                .catch(async error => { await page.screenshot({ path: join(out, 'stuck.png') }); throw error; });
            const answered = (await turns()).at(-1)!.reply!.text;
            report.push({ asked: text, answered, seconds: Math.round((Date.now() - start) / 100) / 10 });
            await writeFile(join(out, 'answers.json'), JSON.stringify(report, null, 2));
            await expect(page.locator('.cloud-line[data-waiting]')).toHaveCount(0, { timeout: 30_000 });
            await hermes.idle();
            return answered;
        }
        expect(await ask('What is 17 times 23? Answer with the number only.')).toContain('391');
        await ask('My lemon tree is called Walter. Please remember that for this chat.');
        const renewed = await hermes.expireAccess();
        expect(await ask('What is my lemon tree called?')).toContain('Walter');
        expect(await renewed(), 'Hermes renewed its access').toBe(true);
        const quoted = await ask('Repeat this line exactly, and nothing else:\n“Ünï” & <b>5 > 3</b> \\n `$HOME` 💡');
        expect(quoted).toContain('<b>5 > 3</b>');
        await ask('Give me a short shopping list for lemonade as Markdown: a heading, a list and a small table with prices.');
        await page.waitForTimeout(1500);
        await page.screenshot({ path: join(out, 'chat-1280.png') });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForTimeout(800);
        await page.screenshot({ path: join(out, 'chat-390.png') });

        const kept = await turns();
        expect((await page.request.delete(api + path, { headers, data: {} })).ok()).toBe(true);
        await hermes.answer();
        expect(await turns()).toEqual(kept);
    } finally {
        try { await writeFile(join(out, 'calls.json'), JSON.stringify(hermes.calls(), null, 2)); } catch { /* It never ran. */ }
        try { await writeFile(join(out, 'usage.json'), JSON.stringify(hermes.usage(), null, 2)); } catch { /* It never ran. */ }
        await hermes.close();
    }
});
