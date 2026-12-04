import { defineAsyncComponent, h } from 'vue';
import type { ToolCardContext, ToolCardModule } from '@or3/plugin-sdk/cards';

export type PortableDesignCard = 'gradient' | 'palette' | 'contrast' | 'shadow' | 'color';
type PortableResultCard = PortableDesignCard | 'image';

/** Discovery selects a host template. The plugin supplies no component or styling. */
export function portableResultCard(value: unknown, fileTool: boolean): PortableResultCard | undefined {
    if (fileTool) return value === 'image' ? value : undefined;
    if (value === 'gradient' || value === 'palette' || value === 'contrast' || value === 'shadow' || value === 'color') return value;
}

const DesignCard = defineAsyncComponent(() => import('~/components/chat/tool-cards/PortableDesignResultCard.vue'));
const ImageCard = defineAsyncComponent(() => import('~/components/chat/tool-cards/PortableImageResultCard.vue'));

export function portableResultCardModule(kind: PortableResultCard): ToolCardModule {
    return {
        mount() {},
        component: (props: { card: ToolCardContext }) => kind === 'image'
            ? h(ImageCard, { card: props.card })
            : h(DesignCard, { card: props.card, kind }),
    };
}

export function resultRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
