<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{ code: number; day: boolean }>();
const condition = computed(() => {
    const code = props.code;
    if (code === 0) return props.day ? 'sun' : 'moon';
    if (code <= 3) return 'cloud';
    if (code <= 48) return 'fog';
    if (code >= 95) return 'storm';
    if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
    return 'rain';
});
</script>

<template>
    <svg viewBox="0 0 64 56" class="size-14 shrink-0" :data-condition="condition" aria-hidden="true">
        <g v-if="code <= 3" :transform="code ? 'translate(21 20) scale(.8)' : 'translate(32 28)'">
            <g v-if="day" class="sun" fill="#f5b73d" stroke="#f5b73d">
                <circle r="11" />
                <path v-for="n in 8" :key="n" :transform="'rotate(' + n * 45 + ')'" d="M0 -16v-5" stroke-linecap="round" stroke-width="3" />
            </g>
            <path v-else class="drift" d="M5 -17a18 18 0 1 0 13 23A17 17 0 0 1 5 -17" fill="#99a7dc" />
        </g>
        <path v-if="code" class="drift" d="M17 36a9 9 0 1 1 2-18 14 14 0 0 1 27 2 8 8 0 1 1 1 16Z" fill="#b4cbe4" stroke="#779cc7" />
        <g v-if="condition === 'rain' || condition === 'snow'">
            <g v-for="n in 4" :key="n" class="fall" :style="{ animationDelay: -n * .37 + 's' }">
                <circle v-if="condition === 'snow'" :cx="8 + n * 10" cy="38" r="2.5" fill="#86bbf0" />
                <path v-else :d="'M' + (8 + n * 10) + ' 38l-3 6'" stroke="#429ce0" stroke-width="2.5" stroke-linecap="round" />
            </g>
        </g>
        <path v-if="condition === 'storm'" class="flash" d="M32 29h10L32 41h7L22 55l6-13h-6Z" fill="#ffbd29" />
        <path v-if="condition === 'fog'" class="drift" d="M12 42h35m-28 6h34" stroke="#93a9c0" stroke-width="3" stroke-linecap="round" />
    </svg>
</template>

<style scoped>
@media (prefers-reduced-motion: no-preference) {
    .sun { animation: spin 12s linear infinite; }
    .drift { animation: drift 2.4s ease-in-out infinite alternate; }
    .fall { animation: fall 1s linear infinite; }
    [data-condition="snow"] .fall { animation-duration: 1.8s; }
    .flash { animation: flash 2s ease-in-out infinite; }
}
@keyframes spin { to { transform: rotate(360deg); } }
@keyframes drift { from { transform: translateX(-5px); } to { transform: translateX(5px); } }
@keyframes fall { from { transform: translateY(-1px); } to { transform: translate(-3px, 12px); opacity: 0; } }
@keyframes flash { 50% { opacity: .25; } }
</style>
