/**
 * @module shared/plugins/isolation/ui-primitives
 *
 * Purpose:
 * The declarative, sanitized UI surface a portable plugin may hand to the host
 * for rendering. Publisher code never renders into the host document: it returns
 * data, and the host renders it with host components.
 *
 * Behavior:
 * - A closed set of primitives: layout, text, sanitized markdown, links,
 *   form fields, tables/lists, progress, buttons and open-document/open-pane.
 * - Visual primitives (`or3-portable-visual-v1`): color and range fields,
 *   swatches, gradient and shadow previews. They carry only hex colors and
 *   bounded numbers; the host builds the CSS from those validated values.
 * - Validation rejects functions, component handles, unknown node types and
 *   oversized values with actionable codes.
 * - Markdown is rendered through a first-party sanitizer that escapes every
 *   publisher-provided character before emitting HTML.
 *
 * Constraints:
 * - No arbitrary Vue components, no editor extensions, no raw HTML pass-through.
 * - Every value length is bounded so a tree cannot flood the renderer.
 *
 * Non-Goals:
 * - Layout/theming (host components own presentation).
 * - RPC transport (see `host-rpc-broker`).
 */

import type { PortableFileOperation } from '@or3/plugin-sdk';
export * from '../../../packages/plugin-sdk/src/ui-validation';

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Minimal, first-party markdown subset: paragraphs, line breaks, bold, italic,
 * inline code, `-`/`1.` lists and https links. Every publisher character is
 * escaped first, so the returned HTML cannot contain publisher markup.
 */
export function renderSanitizedMarkdown(markdown: string): string {
    const escaped = escapeHtml(markdown);
    const blocks = escaped.split(/\n{2,}/);

    const renderInline = (text: string): string =>
        text
            .replace(/`([^`]+)`/g, '<code>$1</code>')
            .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
            .replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>')
            .replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g, '<a href="$2" rel="noopener noreferrer nofollow" target="_blank">$1</a>')
            .replace(/\n/g, '<br>');

    return blocks
        .map((block) => {
            const lines = block.split('\n');
            const isBullet = lines.every((line) => /^-\s+/.test(line));
            const isOrdered = lines.every((line) => /^\d+\.\s+/.test(line));
            if (isBullet) {
                return `<ul>${lines
                    .map((line) => `<li>${renderInline(line.replace(/^-\s+/, ''))}</li>`)
                    .join('')}</ul>`;
            }
            if (isOrdered) {
                return `<ol>${lines
                    .map((line) =>
                        `<li>${renderInline(line.replace(/^\d+\.\s+/, ''))}</li>`
                    )
                    .join('')}</ol>`;
            }
            return `<p>${renderInline(block)}</p>`;
        })
        .join('');
}

const cssNumber = (value: number): string => String(Math.round(value * 100) / 100);

/** `rgb()` for a validated hex color and opacity. */
function rgbCss(hex: string, opacity = 1): string {
    const [red, green, blue] = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
    return opacity >= 1 ? hex : `rgb(${red} ${green} ${blue} / ${cssNumber(opacity)})`;
}

/**
 * Host-built CSS for a validated gradient node. Every token comes from numbers
 * and hex colors the validator already checked, so nothing publisher-authored
 * reaches the style attribute verbatim.
 */
export function portableGradientCss(node: { readonly angle: number; readonly stops: readonly { readonly color: string; readonly position?: number }[] }): string {
    const stops = node.stops.map((stop) => (stop.position === undefined ? stop.color : `${stop.color} ${cssNumber(stop.position)}%`));
    return `linear-gradient(${cssNumber(node.angle)}deg, ${stops.join(', ')})`;
}

/** Host-built `box-shadow` value for validated shadow layers. */
export function portableShadowCss(layers: readonly { readonly x: number; readonly y: number; readonly blur: number; readonly spread: number; readonly color: string; readonly opacity?: number; readonly inset?: boolean }[]): string {
    return layers.map((layer) => [
        layer.inset ? 'inset' : '',
        `${cssNumber(layer.x)}px ${cssNumber(layer.y)}px ${cssNumber(layer.blur)}px ${cssNumber(layer.spread)}px`,
        rgbCss(layer.color, layer.opacity),
    ].filter(Boolean).join(' ')).join(', ');
}

/** The 6-digit lowercase form of a typed `#rgb`/`#rrggbb` value, or null. */
export function portableHexValue(value: unknown): string | null {
    const match = typeof value === 'string' ? /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim()) : null;
    if (!match) return null;
    const digits = match[1]!.toLowerCase();
    return `#${digits.length === 3 ? digits.replace(/./g, (digit) => digit.repeat(2)) : digits}`;
}

/** Host-mediated events a rendered tree can raise. */
export type PortableUiEvent =
    | {
          readonly kind: 'action';
          readonly action: string;
          readonly formId?: string;
          readonly values: Readonly<Record<string, string | boolean>>;
      }
    | { readonly kind: 'local-files'; readonly operation: PortableFileOperation; readonly files: readonly File[] }
    | { readonly kind: 'workspace-files'; readonly operation: PortableFileOperation }
    | { readonly kind: 'file-download'; readonly id: string }
    | { readonly kind: 'open-document'; readonly documentId: string }
    | { readonly kind: 'open-pane'; readonly paneId: string };
