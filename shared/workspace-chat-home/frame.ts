import { frameBindings } from './frame-bindings';
import { containedViewCsp } from '../plugins/isolation/contained-view-policy';
export const widgetAttributes = 'alt data-src data-href data-classes class style title aria-label max value data-field data-countdown data-ended data-date data-weather data-clock data-check data-daily data-timer data-minutes data-bind data-repeat data-format data-if data-class-if data-progress';
export const widgetTags = 'img a div span p small strong em b i h1 h2 h3 h4 ul ol li section article header footer br hr time button progress style';

const controlAttributes = ['data-check', 'data-timer'];
const controlSelector = controlAttributes.map(name => 'button[' + name + ']').join(',');
const controlAttribute = new RegExp('(?:' + controlAttributes.join('|') + ')(?=[\\s=/>])', 'i');
// An HTML parser folds tag and attribute names to lowercase. Check for the
// tokens independently so quoted '>' and malformed spacing cannot hide a key.
// Only the sandbox parses the design and decides which keys actually exist.
export function mayHaveWidgetControls(html: string) {
    return /<button[\s/>]/i.test(html) && controlAttribute.test(html);
}

/** Only this fixed program runs in the opaque-origin frame. User markup is
 * parsed in an inert template, then rebuilt from allowed HTML primitives. */
export const homeWidgetScript = String.raw`
'use strict';
window.addEventListener('message', function connect(event) {
    if (window.origin !== 'null') return;
    if (event.source !== parent || event.data !== 'widget' || !event.ports[0]) return;
    window.removeEventListener('message', connect);
    const port = event.ports[0];
    const root = document.querySelector('main');
    const tags = new Set('${widgetTags}'.split(' '));
    const attributes = new Set('${widgetAttributes}'.split(' '));
    let state = {};
    let fields;
    let nodes = 0;
    function copy(node, depth) {
        if (++nodes > 1000 || depth > 32) throw Error();
        if (node.nodeType === 3) return document.createTextNode(node.data);
        if (node.nodeType !== 1 || !tags.has(node.localName) || node.namespaceURI !== 'http://www.w3.org/1999/xhtml') return null;
        const out = document.createElement(node.localName);
        for (const attr of node.attributes) if (attributes.has(attr.name)) out.setAttribute(attr.name, attr.value);
        for (const child of node.childNodes) {
            const safe = copy(child, depth + 1);
            if (safe) out.append(safe);
        }
        return out;
    }
${frameBindings}
    function follow(event) {
        const link = event.target.closest('a[data-href]');
        if (!event.isTrusted || !link || !destinations.has(link)) return;
        event.preventDefault();
        port.postMessage({ link: destinations.get(link) });
    }
    root.addEventListener('click', follow);
    root.addEventListener('keydown', e => { if (e.key === 'Enter') follow(e); });
    const pad = n => String(n).padStart(2, '0');
    const today = () => new Date().toDateString();
    let needsRefresh = false;
    function refresh() {
        if (!needsRefresh) return;
        for (const el of root.querySelectorAll('[data-date]')) el.textContent = today();
        for (const el of root.querySelectorAll('[data-clock]')) el.textContent = new Date().toLocaleTimeString();
        for (const el of root.querySelectorAll('[data-countdown]')) {
            const date = fields[el.dataset.countdown];
            const seconds = Math.ceil((Date.parse(date + 'T00:00:00') - Date.now()) / 1000);
            el.textContent = seconds > 0 ? Math.floor(seconds / 86400) + 'd ' + pad(Math.floor(seconds / 3600) % 24) + ':' + pad(Math.floor(seconds / 60) % 60) + ':' + pad(seconds % 60) : el.dataset.ended || 'Today!';
        }
        for (const el of root.querySelectorAll('button[data-check]')) {
            const saved = state[el.dataset.check];
            el.setAttribute('aria-pressed', String(el.hasAttribute('data-daily') ? saved === today() : saved === true));
        }
        for (const el of root.querySelectorAll('button[data-timer]')) {
            const seconds = Math.ceil((Number(state[el.dataset.timer]) - Date.now()) / 1000);
            el.textContent = seconds > 0 ? 'Stop · ' + pad(Math.floor(seconds / 60)) + ':' + pad(seconds % 60) : 'Start · ' + fields[el.dataset.minutes] + ' min';
        }
    }
    root.addEventListener('click', event => {
        const el = event.target.closest('button');
        if (!el || !event.isTrusted) return;
        const {check, timer, minutes} = el.dataset;
        if (check) port.postMessage({ key: check, value: el.getAttribute('aria-pressed') === 'true' ? false : el.hasAttribute('data-daily') ? today() : true });
        else if (timer) {
            const duration = Number(fields[minutes]);
            if (duration > 0 && duration <= 1440) port.postMessage({ key: timer, value: state[timer] > Date.now() ? 0 : Date.now() + duration * 60000 });
        }
    });
    let weather = false;
    let lastHeight = -1;
    function reportSize(keys) {
        const rect = root.getBoundingClientRect();
        // A collapsed pane cannot supply meaningful layout measurements.
        if (lastHeight >= 0 && !rect.width) return;
        const height = Math.ceil(rect.height);
        if (height === lastHeight) return;
        lastHeight = height;
        port.postMessage(keys ? { keys, height, weather } : { height, weather });
    }
    port.onmessage = ({data}) => {
        try {
            if (Number.isFinite(data.width) && data.width > 0)
                root.style.maxWidth = data.width + 'px';
            if (typeof data.color === 'string') root.style.color = data.color;
            if (typeof data.primary === 'string' && !Object.hasOwn(fields ?? {}, 'primary'))
                root.style.setProperty('--primary', data.primary);
            if (data.values && fields) {
                renderValues(data.values);
                if (!data.state) {
                    refresh();
                    reportSize();
                }
            }
            if (!data.state && (fields || typeof data.html !== 'string')) return;
            state = data.state ?? {};
            let initialKeys;
            if (!fields) {
                fields = Object.create(null);
                for (const field of data.fields) {
                    fields[field.key] = field.value;
                    if (field.type === 'color') root.style.setProperty('--' + field.key, field.value);
                }
                const template = document.createElement('template');
                template.innerHTML = data.html;
                for (const node of template.content.childNodes) {
                    const safe = copy(node, 0);
                    if (safe) root.append(safe);
                }
                for (const el of root.querySelectorAll('[data-field]:not(style)')) el.textContent = fields[el.dataset.field] ?? '';
                // The trusted host owns the city picker. Neither the city nor forecast enters this frame.
                for (const el of root.querySelectorAll('div[data-weather]')) {
                    weather = el.dataset.weather === 'animated' ? 'animated' : 'static';
                    el.remove();
                }
                if (!weather && !root.querySelector(':not(style)') && !root.innerText.trim()) throw Error();
                // Older designs sometimes add a decorative dot before the label.
                // Keep the built-in state indicator and leave bound content intact.
                for (const button of root.querySelectorAll('button[data-check]')) {
                    const mark = button.firstElementChild;
                    if (mark?.matches('span') && !mark.childElementCount &&
                        !mark.getAttributeNames().some(name => name.startsWith('data-')) &&
                        /^[·○◯●◦☐]$/.test(mark.textContent.trim()) &&
                        mark.nextSibling?.nodeType === 3 && mark.nextSibling.textContent.trim()) mark.remove();
                }
                // Detect clocks before prepareBindings detaches empty repeat
                // templates. Their first rows may arrive after the frame is ready.
                const timed = root.querySelector('[data-date],[data-clock],[data-countdown],[data-daily],[data-timer]');
                prepareBindings(data.values);
                const keys = new Set();
                for (const el of root.querySelectorAll('${controlSelector}'))
                    keys.add(el.dataset.check ?? el.dataset.timer);
                needsRefresh = !!(timed || keys.size);
                if (timed) setInterval(refresh, 1000);
                // An older host sends an empty state placeholder and waits
                // for keys before it supplies the real state and bindings.
                if (!data.state || (!data.values && !Object.keys(state).length)) {
                    port.postMessage({ keys: [...keys] });
                    return;
                }
                initialKeys = [...keys];
            }
            const first = lastHeight === -1;
            refresh();
            // A hidden frame may not receive ResizeObserver deliveries until it
            // becomes visible. The host needs the initial measurement to show it.
            reportSize(initialKeys);
            if (first) new ResizeObserver(() => reportSize()).observe(root);
        } catch { port.postMessage({ failed: true }); }
    };
});
`;
export const homeWidgetDocument = `<!doctype html><html><head><meta charset="utf-8"><style>
[hidden]{display:none!important}*{box-sizing:border-box}body{margin:0;font:15px/1.45 system-ui,sans-serif;overflow-wrap:anywhere}/* Fractional grid tracks can round the iframe viewport down by a device pixel. */
img{max-width:100%;height:auto}a[role=link]{text-decoration:underline;cursor:pointer}main{display:flow-root;padding-inline:1px}
@media (min-resolution:2dppx){main{padding-inline:.5px}}
main>:where(:nth-child(1 of :not(style)):nth-last-child(1 of :not(style))){margin-inline:auto}
button{font:inherit;color:inherit;background:transparent;border:1px solid;border-radius:8px;padding:6px 12px;cursor:pointer}
button[data-check]::before{content:'○  '}button[aria-pressed=true]::before{content:'✓  '}button[aria-pressed=true]{text-decoration:line-through;opacity:.7}
[data-format=markdown]{overflow-wrap:anywhere;overflow-x:auto}
[data-format=markdown] :where(p,ul,ol,pre,table,h1,h2,h3,h4,h5,h6){margin:.4em 0}
[data-format=markdown] :where(ol,ul){padding-inline-start:1.4em}
[data-format=markdown] pre{white-space:pre-wrap}
[data-format=markdown] table{border-collapse:collapse;width:100%}
[data-format=markdown] :where(th,td){padding:.25em .45em;text-align:start;border-bottom:1px solid color-mix(in srgb,currentColor 18%,transparent)}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
</style></head><body><main></main><script>${homeWidgetScript}</script></body></html>`;

// Pin the exact fixed script, like the portable relay. The delivery test
// recomputes this digest from the script in the actual document.
const scriptHash = 'sha256-dUaDTpBmupfSV3HNpQ8r9bBtrsxg65E6OQv5HZPHa2k=';
let rendererDocument: string | undefined;

/** Only host-owned bytes belong here. The design travels over a private port.
 * Meta CSP cannot impose an ancestor policy or sandbox a frame. The embedding
 * iframe must always set sandbox="allow-scripts" before assigning srcdoc. */
export function widgetRendererDocument(): string {
    if (rendererDocument === undefined) {
        const policy = containedViewCsp({}, scriptHash).split('; ')
            .filter(directive => !/^(frame-ancestors|sandbox)\b/.test(directive))
            .join('; ');
        rendererDocument = homeWidgetDocument.replace('<head>',
            '<head><meta http-equiv="Content-Security-Policy" content="' + policy + '">');
    }
    return rendererDocument;
}
