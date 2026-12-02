import { exportLocalDiagram, localImage, localSrcset } from './mermaid-svg-resources.mjs';

async function createRenderer() {
    const [{ default: mermaid }, { default: DOMPurify }] = await Promise.all([import('mermaid'), import('dompurify')]);
    DOMPurify.addHook('uponSanitizeAttribute', (node, attribute) => {
        if (node.namespaceURI === 'http://www.w3.org/1999/xhtml' && ['img', 'source'].includes(node.localName) && attribute.attrName === 'srcset') {
            const checked = localSrcset(attribute.attrValue);
            if (checked) { node.setAttribute('srcset', checked); attribute.forceKeepAttr = true; }
            else attribute.keepAttr = false;
            return;
        }
        const isImage = node.namespaceURI === 'http://www.w3.org/1999/xhtml'
            ? node.localName === 'img' && attribute.attrName === 'src'
            : node.namespaceURI === 'http://www.w3.org/2000/svg' && node.localName === 'image'
                && (attribute.attrName === 'href' || attribute.attrName === 'xlink:href');
        if (!isImage) return;
        if (!localImage(attribute.attrValue)) attribute.keepAttr = false;
        else if (attribute.attrValue.trim().toLowerCase().startsWith('blob:')) attribute.forceKeepAttr = true;
    });

    mermaid.startOnLoad = false;
    const secure = mermaid.mermaidAPI.defaultConfig.secure;
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', secure: [...secure, 'dompurifyConfig'] });
    return async (id, code) => {
        const { svg } = await mermaid.render(id, code);
        return { svg: exportLocalDiagram(window, svg) };
    };
}

const type = window.frameElement?.dataset.or3DiagramType;
if (type !== undefined) {
    // A completed chart already has a type. Fetch its existing Mermaid module
    // alongside the core. Mermaid handles the full grammar and any unknown header.
    const loaders = import.meta.glob('../../../node_modules/mermaid/dist/chunks/mermaid.core/{*Diagram,dagre}-*.mjs', { exhaustive: true });
    const header = type.replace(/(?:-v2|-beta)$/i, '').replace(/Diagram$/i, '').toLowerCase();
    const family = header === 'flowchart' || header === 'graph' ? 'flow' : header;
    for (const [file, load] of Object.entries(loaders)) {
        const name = file.slice(file.lastIndexOf('/') + 1, file.lastIndexOf('-')).toLowerCase();
        if (name === family + 'diagram' || (name === 'dagre' && family === 'flow')) void load().catch(() => {});
    }

    const blankImage = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/%3E';
    // The image-shape renderer waits for decode. Keep the label and measure a
    // blank image when the author's asset is outside the chat image policy.
    window.Image = class extends window.Image {
        get src() { return super.src; }
        set src(value) { super.src = localImage(value) ? value : blankImage; }
    };
    window[Symbol.for('or3.private-mermaid.renderer')] = createRenderer();
}
