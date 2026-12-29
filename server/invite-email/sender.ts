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
    const heading = workspace ? 'Join your team' : 'You’re invited';
    const invitation = workspace && invite.inviterDisplayName
        ? `${invite.inviterDisplayName} has invited you`
        : 'You’ve been invited';
    const intro = workspace
        ? `${invitation} to join a workspace on ${name} as ${roles[invite.role]}.`
        : `Create your ${name} account to start chatting in your own private workspace.`;
    const instruction = workspace
        ? 'Sign in with the email address that received this invitation.'
        : 'Use the email address that received this invitation.';
    const action = workspace ? 'Join workspace' : 'Create account';
    const code = workspace ? '' : token.slice(0, 4) + '-' + token.slice(4);
    const expiry = new Intl.DateTimeFormat('en-US', {
        month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric',
        minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short',
    }).format(invite.expiresAt);
    const footer = 'Keep this invitation private. If you weren’t expecting it, you can ignore this email.';
    const color = appearance === 'slate' ? '#334155' : '#006ec3';
    const link = escapeHtml(url.href);
    // Load a single public asset from the validated origin, without the private invite query.
    const logo = escapeHtml(new URL('/logos/logo-192.png', url.origin).href);
    const text = [heading, intro, instruction, action + '\n' + url.href,
        code && 'Invite code: ' + code, 'Expires ' + expiry, footer].filter(Boolean).join('\n\n');
    const html = `<!doctype html>
<html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f2f6fb">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#f2f6fb">
<tr><td align="center" style="padding:28px 12px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#ffffff"
    style="max-width:552px;border:1px solid #dae4ef;border-radius:20px;font:16px/1.55 Arial,sans-serif;color:#172b43">
<tr><td style="padding:26px 6% 22px;border-bottom:1px solid #e5edf5">
<table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr>
<td width="50"><img src="${logo}" alt="" width="38" height="38" style="display:block;border:0"></td>
<td style="font:bold 21px Arial,sans-serif;color:#123455;letter-spacing:-0.5px;word-break:break-word">${escapeHtml(name)}</td>
</tr></table></td></tr>
<tr><td style="padding:28px 6% 26px">
<h1 style="margin:0 0 12px;font:bold 30px/1.2 Arial,sans-serif;letter-spacing:-0.8px">${heading}</h1>
<p style="margin:0 0 24px;color:#415774;word-break:break-word">${escapeHtml(intro)} ${instruction}</p>
<table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr>
<td bgcolor="${color}" style="border-radius:12px;mso-padding-alt:14px 24px">
<a href="${link}" style="display:inline-block;color:#ffffff;font:bold 16px/20px Arial,sans-serif;padding:14px 24px;text-decoration:none">${action}</a>
</td></tr></table>
${code ? `<table role="presentation" cellspacing="0" cellpadding="0" width="100%" border="0" style="margin-top:24px">
<tr><td bgcolor="#edf6ff" style="padding:14px 18px;border-radius:12px;color:#294f75;font:14px/22px Arial,sans-serif">
Invite code &nbsp; <strong style="display:inline-block;color:#103d69;font:bold 19px/26px monospace;letter-spacing:1px">${code}</strong>
</td></tr></table>` : ''}
<p style="margin:20px 0 0;color:#526780;font-size:14px">Expires ${expiry}</p>
</td></tr>
<tr><td style="border-top:1px solid #e5edf5;padding:20px 6% 24px;font:13px/1.6 Arial,sans-serif;color:#536980">
If the button doesn’t work, copy <a href="${link}" style="color:${color};text-decoration:underline">this invitation link</a> into your browser.
<p style="margin:8px 0 0">${footer}</p>
</td></tr></table>
</td></tr></table></body></html>`;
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
        } else {
            return true;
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
function reserveAttempt(invite: Invitation | { kind: 'verification'; email: string }) {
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

type VerificationMessage = { email: string; code: string; expiresAt: number; signal: AbortSignal };

// Resolve lazily so ordinary requests never read the deployment vault.
// Keep verification credentials off the generic webhook and invite event buses.
async function signupMailer() {
    if (!hasInviteStorage()) return null;
    const current = await currentInstallation();
    if (!current?.item.enabled) return null;
    const settings = current.item.settings;
    if (!settings || blockedReason()) throw new Error('Verification delivery unavailable');
    return async ({ email, code, expiresAt, signal }: VerificationMessage) => {
        if (signal.aborted || !mailbox.test(email) || !/^\d{8}$/.test(code) ||
            !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() ||
            !reserveAttempt({ kind: 'verification', email })) return false;
        const subject = `Verify your email for ${settings.appName}`;
        const text = `Your verification code is ${code}. It expires in 15 minutes. If you did not request this, ignore this email. Never share the code.`;
        return await send({
            from: settings.from, to: email, subject, text, html: `<p>${escapeHtml(text)}</p>`,
        }, settings, signal) === true;
    };
}

const registration = Symbol.for('or3.admin-invite-email.dispose');
export default function register(app: NitroApp) {
    const host = app as NitroApp & { [registration]?: () => void };
    host[registration]?.();
    const offMailer = app.hooks.hook('request', request => {
        request.context.or3SignupMailer ??= signupMailer;
    });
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
        offMailer();
        off();
        close();
        delete host[registration];
    }
    const close = app.hooks.hook('close', dispose);
    host[registration] = dispose;
}
