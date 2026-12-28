import { createHash } from 'node:crypto';
import { defineEventHandler, setResponseHeaders } from 'h3';

// The public page loads no app bundle, analytics or remote assets. Keep the
// secret out of requests, referrers and previews until an explicit click.
const script = `
const button = document.querySelector('button');
const note = document.querySelector('p');
const token = location.hash.slice(1);
if (token.length === 43) button.disabled = false;
else note.textContent = 'Ask the sender for the full link.';
button.onclick = async () => {
    button.disabled = true;
    button.textContent = 'Downloading…';
    try {
        const response = await fetch('/api/shared-file', {
            method: 'POST', credentials: 'omit', redirect: 'error',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({token})
        });
        if (!response.ok) throw Error();
        const link = document.createElement('a');
        link.download = decodeURIComponent(response.headers.get('Content-Disposition').split("''")[1]);
        link.href = URL.createObjectURL(await response.blob());
        document.body.append(link);
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 60000);
        button.textContent = 'Download started';
        note.textContent = 'This link has been used.';
    } catch {
        button.textContent = 'Try again';
        button.disabled = false;
        note.textContent = 'Couldn’t download. If this link was used or expired, ask for a new one.';
    }
};`;
const hash = createHash('sha256').update(script).digest('base64');

export default defineEventHandler(event => {
    setResponseHeaders(event, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'private, no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Robots-Tag': 'noindex, nofollow',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
    });
    return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Shared file · OR3 Chat</title>
<style>html{color-scheme:light dark;font:1rem system-ui}body{display:grid;place-items:center;margin:0;min-height:100svh}
main{max-width:24rem;padding:2rem;text-align:center}h1{font-size:1.45rem}
p{opacity:.75;line-height:1.5}button{font:inherit;font-weight:550;border:none;border-radius:.75rem;padding:.8rem 1.6rem;cursor:pointer;background:CanvasText;color:Canvas}button:disabled{opacity:.6;cursor:default}</style>
<main>OR3 Chat<h1>Someone shared a file with you</h1>
<p role="status">One download. Only open files from people you trust.</p>
<button disabled>Download file</button><noscript>Enable JavaScript to download this file.</noscript></main>
<script>${script}</script></html>`;
});
