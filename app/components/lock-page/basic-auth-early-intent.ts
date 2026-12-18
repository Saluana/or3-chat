import type { BasicAuthPendingAction } from './basic-auth-handoff';

/** State the head script leaves on `window` until the server-rendered form hydrates. */
type EarlyBasicAuthIntent = {
    action: BasicAuthPendingAction | null;
    stop(): void;
};

type EarlyIntentWindow = { __or3LockIntent?: EarlyBasicAuthIntent };

/**
 * Head script for the server-rendered Basic Auth form. Vue's listeners exist
 * only after hydration, so without it a click, tap or Enter made while the app
 * loads does nothing. It records the first action in memory (never the
 * address), marks the form busy exactly as the hydrated form renders it, and
 * leaves everything else to the browser. The form takes the action when it
 * hydrates, which also removes these listeners.
 */
export const BASIC_AUTH_EARLY_INTENT_SCRIPT =
    `(()=>{const d=document,F='[data-or3-ssr-auth-form]';if(window.__or3LockIntent)return;` +
    `const s=window.__or3LockIntent={action:null,stop(){d.removeEventListener('click',c,true);d.removeEventListener('keydown',k,true)}};` +
    `function q(a){const r=d.querySelector(F);if(s.action||!r)return;s.action=a;r.setAttribute('data-or3-pending',a);` +
    `r.querySelectorAll('.lock-page-continue,.lock-page-sign-in').forEach(b=>b.setAttribute('aria-disabled','true'))}` +
    `function c(e){const t=e.target,b=t instanceof Element&&t.closest(F+' .lock-page-continue,'+F+' .lock-page-sign-in');` +
    `if(b)q(b.classList.contains('lock-page-sign-in')?'sign-in':'continue')}` +
    `function k(e){const t=e.target;if(e.key==='Enter'&&!e.isComposing&&t instanceof Element&&t.matches(F+' input[data-or3-ssr-email]')){e.preventDefault();q('continue')}}` +
    `d.addEventListener('click',c,true);d.addEventListener('keydown',k,true)})()`;

/**
 * Take the action recorded before hydration, once, and stop recording. Vue's
 * own listeners handle everything after this point. Only the form hydrating the
 * server's markup gets it: if the app left the page before that, a later visit
 * must not replay an old action.
 */
export function takeEarlyBasicAuthIntent(): BasicAuthPendingAction | null {
    if (typeof window === 'undefined') return null;
    const host = window as Window & EarlyIntentWindow;
    const early = host.__or3LockIntent;
    if (!early) return null;
    delete host.__or3LockIntent;
    try { early.stop(); } catch { /* A malformed value only means nothing was recorded. */ }
    if (!document.querySelector('[data-or3-ssr-auth-form]')) return null;
    return early.action === 'continue' || early.action === 'sign-in' ? early.action : null;
}
