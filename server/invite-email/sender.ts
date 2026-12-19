import { createHmac, randomBytes } from 'node:crypto';
import { inviteOrigin } from '../auth/invite-created';
import { blockedReason, currentInstallation, hasInviteStorage, type Settings } from './installation';

import type { NitroApp, NitroRuntimeHooks } from 'nitropack';

const event = 'auth.invite:action:created';
type Invitation = Parameters<NitroRuntimeHooks[typeof event]>[0];
const prefix = '[or3-cloudflare-invites]';
const mailbox = /^[^\s<>@,;:"\\]+@[^\s<>@,;:"\\]+\.[^\s<>@,;:"\\]+$/;
const roles = { owner: 'an owner', editor: 'an editor', viewer: 'a viewer' };

function escapeHtml(value: string) {
    return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function message(invite: Invitation, settings: Settings, appearance: 'teal' | 'slate') {
    const url = new URL(invite.inviteUrl);
    const token = url.searchParams.get('invite');
    if (!['workspace', 'signup'].includes(invite.kind)) return null;
    const workspace = invite.kind === 'workspace';
    if (invite.kind === 'signup' && !/^[A-HJ-NP-Z2-9]{8}$/.test(token ?? '')) return null;
    if (!mailbox.test(invite.email) || url.origin !== inviteOrigin() || url.username || url.password ||
        url.pathname !== '/' || url.hash || url.searchParams.size !== 1 || !token ||
        !/^[a-zA-Z0-9._-]+$/.test(token) || !Number.isSafeInteger(invite.expiresAt) ||
        invite.expiresAt <= Date.now() || (workspace && !Object.hasOwn(roles, invite.role))) {
        return null;
    }

    const name = settings.appName;
    const subject = workspace ? `Join a workspace on ${name}` : `Your invitation to ${name}`;
    const heading = workspace ? 'Join your team' : 'Create your account';
    const intro = workspace
        ? `You’ve been invited to join a workspace on ${name} as ${roles[invite.role]}.`
        : `You’ve been invited to ${name}. Create your account to get your own private workspace.`;
    const instruction = 'Use the email address that received this invitation.';
    const action = workspace ? 'Join workspace' : 'Accept invitation';
    const code = !workspace && /^[A-HJ-NP-Z2-9]{8}$/.test(token) ? token.slice(0, 4) + '-' + token.slice(4) : '';
    const expiry = 'This invitation expires on ' + new Date(invite.expiresAt).toUTCString() + '.';
    const footer = 'Keep this invitation private. If you weren’t expecting it, you can ignore this email.';
    const color = appearance === 'teal' ? '#096657' : '#334155';
    const link = escapeHtml(url.href);
    const text = [heading, intro, instruction, action + '\n' + url.href,
        code && 'Invite code: ' + code, expiry, footer].filter(Boolean).join('\n\n');
    const html = `<!doctype html>
<html lang="en"><body style="margin:0;background:#f3f5f6;color:#19272d;font:16px/1.55 Arial,sans-serif">
<div style="max-width:520px;margin:32px auto;padding:32px;background:#fff;border:1px solid #dfe6e8;border-radius:14px">
<div style="color:${color};font-weight:bold;font-size:15px">${escapeHtml(name)}</div>
<h1 style="margin:18px 0 12px;font-size:28px;line-height:1.2">${heading}</h1>
<p>${escapeHtml(intro)} ${instruction}</p>
<p style="margin:24px 0"><a href="${link}" style="display:inline-block;background:${color};color:#fff;padding:12px 20px;border-radius:7px;font-weight:bold;text-decoration:none">${action}</a></p>
${code ? `<p>Invite code &nbsp;<strong style="font: bold 18px monospace;letter-spacing:1px">${code}</strong></p>` : ''}
<p style="font-size:14px">${expiry}</p>
<hr style="border:0;border-top:1px solid #dfe6e8;margin:24px 0">
<div style="font-size:13px;color:#4b5b63">If the button doesn’t work, copy this link into your browser.<br>
<a href="${link}" style="color:${color};word-break:break-all">${link}</a>
<p style="margin-bottom:0">${footer}</p></div></div></body></html>`;
    return { from: settings.from, to: invite.email, subject, text, html };
}

type Reply = {
    success?: boolean;
    errors?: { code?: number }[];
    result?: { delivered?: string[]; queued?: string[]; permanent_bounces?: string[]; suppressed_recipients?: string[] };
};

async function send(body: NonNullable<ReturnType<typeof message>>, settings: Settings, signal: AbortSignal) {
    try {
        // OR3 awaits this hook. Never retry an ambiguous result or follow redirects with the link.
        const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${settings.accountId}/email/sending/send`, {
            method: 'POST', redirect: 'error', signal,
            headers: { Authorization: `Bearer ${settings.token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        const reply = await response.json().catch(() => null) as Reply | null;
        if (!response.ok || reply?.success !== true) {
            const code = reply?.errors?.[0]?.code;
            console.warn(prefix, 'Send failed. HTTP', response.status, 'Cloudflare code', Number.isSafeInteger(code) ? code : 'unknown');
            return;
        }
        const result = reply.result;
        if (result?.permanent_bounces?.length || result?.suppressed_recipients?.length) {
            console.warn(prefix, 'Recipient bounced or was suppressed.');
        } else if (!result?.delivered?.includes(body.to) && !result?.queued?.includes(body.to)) {
            console.warn(prefix, 'Cloudflare did not confirm delivery or queueing.');
        }
    } catch {
        // Errors and provider responses can contain credentials or personal information.
        console.warn(prefix, 'Delivery unconfirmed. Check Cloudflare Email Sending activity.');
    }
}

// The site ceiling bounds this process-local list to 100 entries. Check and
// reserve all limits synchronously, so a refusal consumes no other allowance.
let rateKey: Buffer | undefined;
type Attempt = { at: number; recipient: string; workspace?: string; inviter?: string };
let attempts: Attempt[] = [];
function reserveAttempt(invite: Invitation) {
    const at = Date.now();
    attempts = attempts.filter(entry => entry.at > at - 3_600_000);
    if (attempts.length >= 100) return false;
    // Workers prohibit random generation while evaluating the module.
    const recipient = createHmac('sha256', rateKey ??= randomBytes(32)).update(invite.email.toLowerCase()).digest('hex');
    if (attempts.filter(entry => entry.recipient === recipient).length >= 3) return false;
    if (invite.kind === 'workspace') {
        const { workspaceId: workspace, invitedByUserId: inviter } = invite;
        if (!workspace || !inviter ||
            attempts.filter(entry => entry.workspace === workspace).length >= 30 ||
            attempts.filter(entry => entry.inviter === inviter).length >= 30) return false;
        attempts.push({ at, recipient, workspace, inviter });
    } else {
        attempts.push({ at, recipient });
    }
    return true;
}

async function deliver(invite: Invitation, signal: AbortSignal) {
    if (!hasInviteStorage() || blockedReason()) return;
    const current = await currentInstallation();
    if (!current?.item.enabled || !current.item.settings || signal.aborted) return;
    const body = message(invite, current.item.settings, current.item.manifest.appearance);
    if (!body) {
        console.warn(prefix, 'Skipped an invalid or expired invitation.');
        return;
    }
    if (!reserveAttempt(invite)) {
        console.warn(prefix, 'Delivery rate limited.');
        return;
    }
    await send(body, current.item.settings, signal);
}

const registration = Symbol.for('or3.admin-invite-email.dispose');
export default function register(app: NitroApp) {
    const host = app as NitroApp & { [registration]?: () => void };
    host[registration]?.();
    const off = app.hooks.hook(event, async invite => {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<void>(resolve => {
            timer = setTimeout(() => {
                controller.abort();
                console.warn(prefix, 'Delivery deadline reached.');
                resolve();
            }, 5000);
        });
        try { await Promise.race([deliver(invite, controller.signal), deadline]); }
        catch { console.warn(prefix, 'Delivery unavailable.'); }
        finally { clearTimeout(timer); }
    });
    function dispose() {
        off();
        close();
        delete host[registration];
    }
    const close = app.hooks.hook('close', dispose);
    host[registration] = dispose;
}
