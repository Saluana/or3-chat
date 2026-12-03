import { tokenize, tokenTypes } from 'css-tree/tokenizer';

const words = value => new Set(value.trim().split(/\s+/));
const svg = 'http://www.w3.org/2000/svg';
const html = 'http://www.w3.org/1999/xhtml';
const math = 'http://www.w3.org/1998/Math/MathML';
export const localImage = value => typeof value === 'string' && /^(?:data:image\/|blob:)/i.test(value.trim());

// Only passive drawing, label and accessibility elements enter the parent
// document. In particular an animation must not replace a checked attribute.
const elements = new Map([
    [svg, words(`svg g defs style title desc path rect circle ellipse line polyline polygon text tspan
        textPath marker symbol use linearGradient radialGradient stop pattern mask clipPath filter
        feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix feDiffuseLighting
        feDisplacementMap feDistantLight feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR
        feGaussianBlur feImage feMerge feMergeNode feMorphology feOffset fePointLight feSpecularLighting
        feSpotLight feTile feTurbulence image foreignObject a switch view`)],
    [html, words(`a abbr address article aside b bdi bdo blockquote br caption cite code col colgroup
        dd del details dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img ins
        kbd li main mark meter ol p picture pre progress q rp rt ruby s samp section small source span
        strong sub summary sup table tbody td tfoot th thead time tr u ul var wbr`)],
    [math, words(`math semantics annotation maction menclose merror mfenced mfrac mi mmultiscripts
        mn mo mover mpadded mphantom mprescripts mroot mrow ms mspace msqrt mstyle msub msubsup
        msup mtable mtd mtext mtr munder munderover none`)],
]);
const attributes = words(`id class role tabindex title lang dir width height x y x1 x2 y1 y2 dx dy
    cx cy r rx ry d points pathLength transform viewBox preserveAspectRatio version xmlns xmlns:xlink
    refX refY markerWidth markerHeight markerUnits orient patternUnits patternContentUnits patternTransform
    gradientUnits gradientTransform spreadMethod offset clipPathUnits maskUnits maskContentUnits
    filterUnits primitiveUnits result in in2 stdDeviation type values mode operator k1 k2 k3 k4
    slope intercept amplitude exponent scale baseFrequency numOctaves seed stitchTiles radius
    surfaceScale diffuseConstant specularConstant specularExponent xChannelSelector yChannelSelector
    textLength lengthAdjust startOffset method spacing alt target rel scope colspan rowspan align
    sizes media loading decoding open min max value low high optimum datetime
    encoding displaystyle mathvariant scriptlevel stretchy fence separator accent accentunder
    display mathsize lspace rspace minsize maxsize linethickness columnalign rowalign columnspacing
    rowspacing columnspan symmetric largeop movablelimits bevelled xml:space`);

// These properties accept geometry, text or colors. The browser cannot use
// their computed values as an image or document URL.
const presentation = words(`alignment-baseline background-color baseline-shift border border-top
    border-bottom border-left border-right border-radius border-color border-width border-style
    border-collapse border-spacing box-shadow box-sizing break-inside caption-side clear color color-scheme
    color-interpolation color-interpolation-filters column-gap direction display dominant-baseline
    fill-opacity fill-rule flood-color flood-opacity float font font-family font-kerning font-size
    font-stretch font-style font-variant font-weight height isolation left letter-spacing lighting-color
    line-height max-height max-width min-height min-width mix-blend-mode opacity order outline
    overflow overflow-wrap overflow-x overflow-y paint-order pointer-events position right
    shape-rendering stop-color stop-opacity stroke-dasharray stroke-dashoffset stroke-linecap
    stroke-linejoin stroke-miterlimit stroke-opacity stroke-width table-layout text-align text-anchor
    text-decoration text-decoration-color text-indent text-orientation text-overflow text-rendering
    text-shadow text-transform top bottom transform transform-box transform-origin transition
    unicode-bidi user-select vector-effect vertical-align visibility white-space width word-break
    word-spacing word-wrap writing-mode z-index --mermaid-font-family --mermaid-alt-font-family`);
const images = words('background background-image border-image border-image-source list-style list-style-image mask-image cursor');
const resources = words('fill stroke filter clip-path mask marker marker-start marker-mid marker-end offset-path content');
const functions = words(`rgb rgba hsl hsla hwb lab lch oklab oklch color color-mix light-dark
    min max clamp calc round mod rem abs sign linear-gradient radial-gradient conic-gradient
    repeating-linear-gradient repeating-radial-gradient repeating-conic-gradient blur brightness
    contrast drop-shadow grayscale hue-rotate invert opacity saturate sepia inset circle ellipse
    polygon path rect xywh counter counters`);
const safeFamilies = /^(?:margin-|padding-|border-(?:top|right|bottom|left|start|end)-|font-(?:variant|feature|variation|synthesis)-?|align-|justify-|flex(?:-|$)|grid(?:-|$)|animation(?:-|$)|transition-|text-decoration-)/;
const isPresentation = name => presentation.has(name) || name === 'padding' || name === 'margin' || safeFamilies.test(name);

export function localSrcset(value) {
    // The HTML candidate algorithm reads a URL up to ASCII whitespace. A
    // comma inside a data URL belongs to the URL. Keep only usable candidates.
    const candidates = [];
    const space = char => /[\t\n\f\r ]/.test(char);
    for (let pos = 0; pos < value.length;) {
        while (pos < value.length && (space(value[pos]) || value[pos] === ',')) pos++;
        let start = pos;
        while (pos < value.length && !space(value[pos])) pos++;
        let url = value.slice(start, pos), descriptor = '';
        if (url.endsWith(',')) url = url.replace(/,+$/, '');
        else {
            start = pos;
            while (pos < value.length && value[pos] !== ',') pos++;
            descriptor = value.slice(start, pos).trim();
        }
        if (localImage(url) && (!descriptor || /^(?:\d+w|(?:\d+(?:\.\d+)?|\.\d+)x)$/.test(descriptor))) {
            candidates.push(descriptor ? `${url} ${descriptor}` : url);
        }
    }
    return candidates.join(', ');
}

function safeValue(name, value, localId) {
    if (isPresentation(name)) return true;
    const typedImageProperty = resources.has(name) || images.has(name);
    if (!typedImageProperty && (name.startsWith('--') || !CSS.supports(name, 'inherit'))) return false;
    const allowedUrl = url => !url.includes('\\') && (localId(url) || (images.has(name) && localImage(url)));
    let permitted = true, quotedUrl = false;
    const stack = [];
    tokenize(value, (type, start, end) => {
        if (!permitted || type === tokenTypes.WhiteSpace || type === tokenTypes.Comment) return;
        const raw = value.slice(start, end);
        const parent = stack[stack.length - 1];
        if (parent === 'url') {
            if (type === tokenTypes.String && !quotedUrl) {
                permitted = allowedUrl(raw.slice(1, -1)); quotedUrl = true;
            } else if (type === tokenTypes.RightParenthesis && quotedUrl) {
                stack.pop(); quotedUrl = false;
            } else permitted = false;
        } else if (type === tokenTypes.Url) {
            permitted = typedImageProperty && raw.endsWith(')') && allowedUrl(raw.slice(4, -1).trim());
        } else if (type === tokenTypes.Function) {
            const fn = raw.slice(0, -1).toLowerCase();
            permitted = (typedImageProperty && fn === 'url') || functions.has(fn) || (images.has(name) && (fn === 'image-set' || fn === '-webkit-image-set'
                || (fn === 'type' && parent?.endsWith('image-set'))));
            stack.push(fn);
        } else if (!typedImageProperty && type === tokenTypes.String) {
            permitted = false;
        } else if (type === tokenTypes.String && parent !== 'type' && stack.some(fn => fn.endsWith('image-set'))) {
            permitted = allowedUrl(raw.slice(1, -1));
        } else if (type === tokenTypes.LeftParenthesis) stack.push('(');
        else if (type === tokenTypes.RightParenthesis) permitted = stack.pop() !== undefined;
        else if (type === tokenTypes.BadUrl || type === tokenTypes.BadString || type === tokenTypes.AtKeyword) permitted = false;
    });
    return permitted && stack.length === 0;
}

function privateValue(name, value, localId) {
    if (safeValue(name, value, localId)) return value;
    const paint = name === 'fill' || name === 'stroke' || name === 'background' || name.startsWith('--');
    if (!paint || !CSS.supports('color', value)) return;
    // A paint may normally be either a color or a fetched resource. Put a
    // dynamic theme color in a color-typed context so it can still respond to
    // theme changes without a later custom-property change introducing a URL.
    const color = `color-mix(in srgb, ${value} 100%, transparent)`;
    if (CSS.supports('color', color)) return color;
}

// Parse declaration boundaries and at-rules with the browser's CSS parser.
// Keep conditional styling and keyframes. Imports, font registrations and
// other resource-defining rules stay in the private measurement document.
function cleanRules(list, cleanDeclarations) {
    for (let i = list.cssRules.length - 1; i >= 0; i--) {
        const rule = list.cssRules[i];
        if (rule.type === 1 || rule.type === 8 || rule.constructor.name === 'CSSNestedDeclarations') {
            cleanDeclarations(rule.style);
            if ('cssRules' in rule) cleanRules(rule, cleanDeclarations);
        } else if (rule.type === 4 || rule.type === 7 || rule.type === 12
            || ['CSSContainerRule', 'CSSLayerBlockRule', 'CSSScopeRule', 'CSSStartingStyleRule'].includes(rule.constructor.name)) {
            cleanRules(rule, cleanDeclarations);
        } else if (typeof list.deleteRule === 'function') {
            list.deleteRule(i);
        }
    }
}

export function exportLocalDiagram(realm, markup) {
    const template = realm.document.createElement('template');
    template.innerHTML = markup;
    const root = template.content.firstElementChild;
    if (root?.namespaceURI !== svg || root.localName !== 'svg') throw new Error('Invalid diagram output');
    for (const node of root.querySelectorAll('*')) {
        if (!elements.get(node.namespaceURI)?.has(node.localName)) node.remove();
    }
    const ids = new Set([root.id, ...Array.from(root.querySelectorAll('[id]'), node => node.id)]);
    const localId = value => value.startsWith('#') && ids.has(value.slice(1));
    const cleanDeclarations = style => {
        for (const name of Array.from(style)) {
            const value = style.getPropertyValue(name);
            const result = privateValue(name, value, localId);
            if (result === undefined) style.removeProperty(name);
            else if (result !== value) style.setProperty(name, result, style.getPropertyPriority(name));
        }
    };
    for (const node of [root, ...root.querySelectorAll('*')]) {
        const tag = node.localName;
        for (const attribute of Array.from(node.attributes)) {
            const name = attribute.name, value = attribute.value.trim();
            if (name === 'style') {
                cleanDeclarations(node.style);
            } else if (name === 'srcset' && node.namespaceURI === html && (tag === 'img' || tag === 'source')) {
                const srcset = localSrcset(value);
                if (srcset) node.setAttribute('srcset', srcset);
                else node.removeAttributeNode(attribute);
            } else if (name === 'href' || name === 'xlink:href' || name === 'src') {
                const passiveLink = tag === 'a' && name !== 'src';
                const image = tag === 'img' ? name === 'src' : (tag === 'image' || tag === 'feImage') && name !== 'src';
                const reference = node.namespaceURI === svg && name !== 'src'
                    && ['use','textPath','linearGradient','radialGradient','pattern','filter'].includes(tag) && localId(value);
                if (!passiveLink && !reference && !(image && localImage(value))) node.removeAttributeNode(attribute);
            } else if (!attributes.has(name) && !name.startsWith('aria-') && !name.startsWith('data-')) {
                const result = privateValue(name, value, localId);
                if (result === undefined) node.removeAttributeNode(attribute);
                else if (result !== value) node.setAttribute(name, result);
            }
        }
        if (tag === 'style') {
            const sheet = new realm.CSSStyleSheet();
            sheet.replaceSync(node.textContent);
            cleanRules(sheet, cleanDeclarations);
            node.textContent = Array.from(sheet.cssRules, rule => rule.cssText).join('\n');
        }
    }
    return new realm.XMLSerializer().serializeToString(root);
}
