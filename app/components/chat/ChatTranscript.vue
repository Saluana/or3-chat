<script setup lang="ts" generic="T extends { id?: string; stream_id?: string }">
import type { ComponentPublicInstance } from 'vue';
import { Or3Scroll } from 'or3-scroll';
import 'or3-scroll/style.css';
import './message-list.css';
import { CHAT_MESSAGE_ROW_CLASS } from './message-layout';
import type { useChatViewport } from './useChatViewport';

const props = withDefaults(defineProps<{
    viewport: ReturnType<typeof useChatViewport>;
    items: T[];
    itemKey: (item: T) => string;
    contentKey: string;
    inputHeight: number;
    paddingBottom: number;
    tailCount: number;
    entering: ReadonlySet<string>;
    maintainBottom?: boolean;
    mutationMode?: 'append-prepend' | 'arbitrary';
    lastRow?: (element: Element | ComponentPublicInstance | null) => void;
}>(), { maintainBottom: true, mutationMode: 'append-prepend' });
const emit = defineEmits<{ arrivalEnd: [event: AnimationEvent, key: string] }>();
const { listProps, bindScroller, onScroll, historyNavigation, hasScrolledPastTop } = props.viewport;
</script>

<template>
    <Or3Scroll
        :ref="bindScroller"
        v-bind="listProps"
        :prefetch-overscan="2400"
        :items="items"
        :item-key="itemKey"
        :content-key="contentKey"
        :mutation-mode="mutationMode"
        :maintain-bottom="maintainBottom"
        :padding-bottom="paddingBottom"
        :tail-count="tailCount"
        class="chat-message-list"
        :class="{ 'chat-stable-rows': tailCount > 0 }"
        :data-scrolled="hasScrolledPastTop || undefined"
        :style="{ scrollbarGutter: 'stable', '--composer-height': inputHeight + 'px' }"
        @wheel.passive="historyNavigation = true"
        @touchmove.passive="historyNavigation = true"
        @pointerdown.self="historyNavigation = true"
        @keydown="historyNavigation = true"
        @focusin="historyNavigation = true"
        @scroll="onScroll"
    >
        <template #default="{ item, index }">
            <div
                :key="itemKey(item) || index"
                :ref="index === items.length - 1 ? lastRow : undefined"
                class="chat-message-row"
                :class="[CHAT_MESSAGE_ROW_CLASS, { 'or3-new-content': entering.has(itemKey(item)) }]"
                :data-msg-id="item.id"
                :data-stream-id="item.stream_id"
                @animationend.self="emit('arrivalEnd', $event, itemKey(item))"
            >
                <slot :item="item" :index="index" />
            </div>
        </template>
    </Or3Scroll>
</template>
