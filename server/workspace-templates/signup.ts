import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { deleteCookie, getCookie, setCookie, type H3Event } from 'h3';
import { templateSlug, templateTermsSchema } from '../../shared/workspace-templates/schema';
import { published, TEMPLATE_INTENT } from './store';
import { beginSetup } from './setup';

function signature(key: string, payload: string) {
    return createHmac('sha256', key).update('or3-template-signup:' + payload).digest('base64url');
}
export function issueSignupIntent(event: H3Event, slug: string, key: string, terms = '') {
    const payload = slug + '.' + (Date.now() + 30 * 60_000) + '.' + terms;
    setCookie(event, TEMPLATE_INTENT, payload + '.' + signature(key, payload), {
        httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/', maxAge: 1800,
    });
}
export async function consumeSignupIntent(event: H3Event, user: string, firstWorkspace?: string) {
    const cookie = getCookie(event, TEMPLATE_INTENT);
    if (!cookie) return false;
    const clear = () => deleteCookie(event, TEMPLATE_INTENT, { path: '/' });
    const [slug, expires, terms, mac, extra] = cookie.split('.');
    if (!firstWorkspace || extra !== undefined || !templateSlug.safeParse(slug).success ||
        (terms && !templateTermsSchema.safeParse(terms).success) ||
        !expires || !/^\d{13}$/.test(expires) || Number(expires) <= Date.now() || !mac || !/^[\w-]{43}$/.test(mac)) {
        clear(); return false;
    }
    // Sign-in must not fail here: on retry the account already exists, so its first workspace
    // would never be provisioned. Any failure falls back to a normal first workspace.
    let assigned = false;
    try {
        const publication = await published(event, slug!, 'setup');
        if (timingSafeEqual(Buffer.from(mac), Buffer.from(signature(publication.record.intentKey, slug + '.' + expires + '.' + terms))))
            assigned = !!await beginSetup(event, user, slug!, randomUUID(), publication, terms || undefined, firstWorkspace);
    } catch (error) {
        if ((error as { statusCode?: number }).statusCode !== 404)
            console.warn('[templates] Signup template was not applied', error instanceof Error ? error.message : 'unknown error');
    }
    clear();
    return assigned;
}
