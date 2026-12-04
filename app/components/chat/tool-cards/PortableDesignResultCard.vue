<script setup lang="ts">
import { computed } from 'vue';
import type { ToolCardContext } from '@or3/plugin-sdk/cards';
import PortableUiTree from '~/components/plugins/PortableUiTree.vue';
import { resultRecord, type PortableDesignCard } from '~/utils/chat/portable-result-card';
import { PORTABLE_UI_MAX_SHADOW_PX, portableHexValue, type PortableUiNode } from '~~/shared/plugins/isolation/ui-primitives';

const props = defineProps<{ card: ToolCardContext; kind: PortableDesignCard }>();
// Match only the declarations these tools produce. CSS reaches the DOM solely
// through the host primitives, which assemble it from colors and numbers.
const cssNumber = String.raw`(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)`;
const gradient = new RegExp(`^linear-gradient\\(${cssNumber}deg, (#[a-f0-9]{6}), (#[a-f0-9]{6})\\)$`, 'i');
const shadow = new RegExp(`^box-shadow: ${cssNumber}px ${cssNumber}px ${cssNumber}px ${cssNumber}px (#[a-f0-9]{6});$`, 'i');
const swatch = (color: string, description?: string): PortableUiNode => ({
    type: 'swatch', color, label: color.toUpperCase(), description,
});
const copy = (label: string, text: string): PortableUiNode => ({ type: 'result', label, text });
const row = (children: PortableUiNode[]): PortableUiNode => ({ type: 'stack', direction: 'row', children });

function verdict(label: string, passed: boolean): PortableUiNode {
    return { type: 'badge', label: `${label}: ${passed ? 'Pass' : 'Fail'}`, tone: passed ? 'success' : 'danger' };
}

const nodes = computed<PortableUiNode[]>(() => {
    const result = resultRecord(props.card.result);
    const css = typeof result.css === 'string' && result.css.length <= 256 ? result.css : '';
    switch (props.kind) {
        case 'gradient': {
            const parsed = gradient.exec(css);
            if (!parsed) return [];
            const [, degrees, start, end] = parsed;
            const angle = Number(degrees);
            if (!start || !end || !Number.isFinite(angle) || Math.abs(angle) >= 360) return [];
            return [
                { type: 'gradient', label: `Gradient from ${start} to ${end} at ${angle}°`, angle, stops: [{ color: start }, { color: end }] },
                row([swatch(start, 'Start'), swatch(end, 'End')]),
                copy('CSS declaration', `background-image: ${css};`),
            ];
        }
        case 'palette': {
            if (!Array.isArray(result.colors) || (result.colors.length !== 2 && result.colors.length !== 3)) return [];
            const colors = result.colors.map(portableHexValue).filter(color => color !== null);
            if (colors.length !== result.colors.length) return [];
            const roles = colors.length === 2 ? ['Base', 'Complement'] : ['Base', 'Triad +120°', 'Triad +240°'];
            return [row(colors.map((color, i) => swatch(color, roles[i]))), copy('Palette', colors.join(', '))];
        }
        case 'contrast': {
            const args = resultRecord(props.card.args);
            const foreground = portableHexValue(args.foreground ?? '#000000');
            const background = portableHexValue(args.background ?? '#ffffff');
            const { ratio, aaNormal, aaLarge, aaaNormal, aaaLarge } = result;
            if (!foreground || !background || typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 1 || ratio > 21
                || typeof aaNormal !== 'boolean' || typeof aaLarge !== 'boolean' || typeof aaaNormal !== 'boolean' || typeof aaaLarge !== 'boolean') return [];
            return [
                { type: 'swatch', color: background, textColor: foreground, label: 'Large text sample', description: 'Normal text sample' },
                { type: 'text', text: `Contrast ratio ${(Math.floor(ratio * 100) / 100).toFixed(2)}:1` },
                row([verdict('AA normal text', aaNormal), verdict('AA large text', aaLarge),
                    verdict('AAA normal text', aaaNormal), verdict('AAA large text', aaaLarge)]),
            ];
        }
        case 'shadow': {
            const parsed = shadow.exec(css);
            if (!parsed) return [];
            const [, offsetX, offsetY, radius, spreadPx, color] = parsed;
            const x = Number(offsetX), y = Number(offsetY), blur = Number(radius), spread = Number(spreadPx);
            if (!color || ![x, y, blur, spread].every(Number.isFinite) || blur < 0) return [];
            const limit = PORTABLE_UI_MAX_SHADOW_PX;
            const clamp = (value: number) => Math.max(-limit, Math.min(limit, value));
            const shadows = [{ x: clamp(x), y: clamp(y), blur: clamp(blur), spread: clamp(spread), color }];
            return [
                { type: 'shadow', surface: 'light', label: 'Light surface', shadows },
                { type: 'shadow', surface: 'dark', label: 'Dark surface', shadows },
                ...(Math.max(Math.abs(x), Math.abs(y), blur, Math.abs(spread)) > limit
                    ? [{ type: 'text' as const, text: `Preview values are limited to ${limit} px.` }] : []),
                copy('CSS declaration', css),
            ];
        }
        case 'color': {
            const hex = portableHexValue(result.hex);
            if (!hex || typeof result.rgb !== 'string' || typeof result.hsl !== 'string'
                || result.rgb.length > 80 || result.hsl.length > 80) return [];
            return [swatch(hex), copy('HEX', hex), copy('RGB', result.rgb), copy('HSL', result.hsl)];
        }
    }
});
</script>

<template>
    <div class="max-w-xl space-y-2">
        <p class="text-sm font-semibold">{{ { gradient: 'Gradient', palette: 'Palette', contrast: 'Contrast check', shadow: 'Shadow', color: 'Color conversion' }[kind] }}</p>
        <PortableUiTree v-if="nodes.length" :nodes="nodes" />
        <p v-else class="text-sm text-muted">Preview unavailable.</p>
    </div>
</template>
