import frameEntry from './mermaid-frame.mjs?url';

let pending;

function appendHostRules(output, sheet, ancestors = []) {
    if (!sheet || ancestors.includes(sheet)) return false;
    let rules;
    try { rules = sheet.cssRules; }
    catch { return false; } // The browser withholds cross-origin rules.
    for (const rule of rules) {
        // The corresponding loaded FontFace objects are shared below.
        if (rule.type === CSSRule.FONT_FACE_RULE) continue;
        if (rule.type !== CSSRule.IMPORT_RULE) {
            output.push(rule.cssText);
            continue;
        }
        // Read the parent's already-loaded import. The private document can
        // apply its cascade and media conditions without fetching its URL.
        const imported = [];
        if (!rule.supportsText || CSS.supports(rule.supportsText)) {
            appendHostRules(imported, rule.styleSheet, [...ancestors, sheet]);
        }
        let text = imported.join('\n');
        if (rule.media.mediaText) text = `@media ${rule.media.mediaText} { ${text} }`;
        if (rule.layerName != null) text = `@layer ${rule.layerName} { ${text} }`;
        output.push(text);
    }
    return true;
}

function hostStyles(doc) {
    const end = doc.createComment('diagram styles');
    doc.head.append(end);
    let mirrors = new Map();
    return () => {
        const active = new Map();
        for (const sheet of [...document.styleSheets, ...(document.adoptedStyleSheets || [])]) {
            const media = sheet.media.mediaText;
            if (sheet.disabled || (media && !window.matchMedia(media).matches)) continue;
            const rules = [];
            if (!appendHostRules(rules, sheet)) continue;
            const css = rules.join('\n');
            let entry = mirrors.get(sheet);
            if (!entry) {
                const style = doc.createElement('style');
                let hint;
                if (sheet.href) {
                    // Vite checks existing stylesheet links before loading lazy
                    // chunks. This disabled link represents the mirrored rules.
                    hint = doc.createElement('link');
                    hint.rel = 'stylesheet';
                    hint.disabled = true;
                    hint.href = sheet.href;
                    doc.head.append(hint);
                }
                entry = { style, hint, css: undefined };
            }
            // Editing a CSS rule in place keeps both the stylesheet and rule
            // objects. Only the sheets whose current text changed need reparsing.
            if (entry.css !== css) {
                entry.style.textContent = css;
                entry.css = css;
            }
            active.set(sheet, entry);
        }
        for (const [sheet, entry] of mirrors) {
            if (active.has(sheet)) continue;
            entry.style.remove();
            entry.hint?.remove();
        }
        const ordered = Array.from(active.values(), entry => entry.style);
        if (!mirrors.size) {
            end.before(...ordered);
        } else {
            let next = end;
            for (let i = ordered.length - 1; i >= 0; i--) {
                const style = ordered[i];
                if (style.nextSibling !== next) doc.head.insertBefore(style, next);
                next = style;
            }
        }
        mirrors = active;
    };
}

// Mermaid uses the global document, detached Image objects, CSS and live SVG
// measurement. Keep those globals in their own document. Only the exported
// SVG is displayed in the chat's existing inline diagram.
export function prepareLocalMermaid(code) {
    if (pending) return pending;
    const frame = document.createElement('iframe');
    frame.dataset.or3DiagramType = /^\s*([\w-]+)/.exec(code.slice(0, 64))?.[1] || '';
    frame.setAttribute('sandbox', 'allow-same-origin allow-scripts');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0;visibility:hidden;pointer-events:none';
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    const policy = `default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}' 'strict-dynamic'; base-uri 'none'; form-action 'none'`;
    const src = frameEntry.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
    frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}"><body><script type="module" nonce="${nonce}" src="${src}"></script></body>`;
    pending = new Promise((resolve, reject) => {
        frame.onload = async () => {
            frame.onload = null;
            try {
                const realm = frame.contentWindow;
                const key = Symbol.for('or3.private-mermaid.renderer');
                const draw = await realm[key];
                if (typeof draw !== 'function') throw new Error('Failed to load diagram renderer');
                delete realm[key];
                resolve({ realm, draw, syncStyles: hostStyles(realm.document) });
            } catch (error) { reject(error); }
        };
        frame.onerror = () => reject(new Error('Failed to open diagram measurement document'));
        document.body.append(frame);
    }).catch(error => { frame.remove(); pending = undefined; throw error; });
    return pending;
}

export async function renderLocalMermaid(id, code) {
    const { realm, draw, syncStyles } = await prepareLocalMermaid(code);
    try {
        syncStyles();
        for (const face of document.fonts) {
            if (face.status !== 'loaded' || realm.document.fonts.has(face)) continue;
            try {
                realm.document.fonts.add(face);
            } catch (error) {
                if (error?.name !== 'InvalidModificationError') throw error;
            }
        }
        for (const [source, copy] of [[document.documentElement, realm.document.documentElement], [document.body, realm.document.body]]) {
            for (const attribute of [...copy.attributes, ...source.attributes]) {
                const name = attribute.name;
                if (name === 'class' || name === 'style' || name === 'dir' || name === 'lang' || name.startsWith('data-')) {
                    if (source.hasAttribute(name)) copy.setAttribute(name, source.getAttribute(name));
                    else copy.removeAttribute(name);
                }
            }
        }
        return await draw(id, code);
    } catch (error) {
        // Errors constructed in the measurement realm use its Error prototype.
        throw new Error(typeof error?.message === 'string' ? error.message : 'Failed to render mermaid diagram');
    }
}
