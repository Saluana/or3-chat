import selectorParser from 'postcss-selector-parser';

// WebKit can keep :hover matching the last tapped control. On touch-only
// screens give the same feedback during the press, then return to rest.
// Rewrite only the pseudo-class, keeping focus, selection and open states.
const pressSelector = selectorParser((selectors) => {
    selectors.walkPseudos((pseudo) => {
        if (pseudo.value === ':hover') pseudo.value = ':active';
    });
});

export default function touchHover() {
    return {
        postcssPlugin: 'or3-touch-hover',
        Once(root, { atRule }) {
            const rules = [];
            root.walkRules(/:hover\b/, (rule) => {
                const file = rule.source?.input.file?.replaceAll('\\', '/') ?? '';
                if (!/\/app\/(assets|components|theme|pages|layouts)\//.test(file) || file.includes('/node_modules/')) return;
                for (let p = rule.parent; p; p = p.parent) {
                    if (p.type === 'atrule' && p.name === 'media' && /\bhover\s*:/.test(p.params)) return;
                }
                rules.push(rule);
            });
            // Process children first so a nested rule is transformed only once.
            for (const rule of rules.reverse()) {
                const selector = pressSelector.processSync(rule.selector);
                if (selector === rule.selector) continue;
                const hover = atRule({ name: 'media', params: '(hover: hover)' });
                const touch = atRule({ name: 'media', params: '(hover: none)' });
                touch.append(rule.clone({ selector }));
                rule.replaceWith(hover, touch);
                hover.append(rule);
            }
        },
    };
}
