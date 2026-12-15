<script lang="ts">
// Private to this page. A mount can reuse a forecast only after reading the
// same stored city for the same account, workspace and widget.
const forecasts = new Map<string, { name: string; deadline: number; data: Forecast }>();
</script>

<script setup lang="ts">
import WeatherMotion from './WeatherMotion.vue';
import { computed, ref, shallowRef, watch } from 'vue';
import { useDocumentVisibility } from '@vueuse/core';
import { liveQuery } from 'dexie';
import { getForecast, type Forecast } from '~/utils/weather';
import { readMemory, updateMemory } from './widget-memory';

const props = defineProps<{ visible: boolean; scope?: string; readScope?: string; animated?: boolean }>();
const emit = defineEmits<{ city: [value: string] }>();
const city = ref('');
const editing = ref(true);
const pending = ref(false);
const error = ref('');
const forecast = shallowRef<Forecast>();
const visibility = useDocumentVisibility();
const active = computed(() => props.visible && visibility.value === 'visible');
const target = shallowRef<{ name: string; save: boolean; deadline: number }>();
const savedCity = ref('');
const restoring = ref(false);
let changed = false;

async function remember(value: string) {
    emit('city', value);
    if (!props.scope) return;
    try {
        await updateMemory(props.scope + ':weather', value ? { key: 'city', value } : null);
    } catch { error.value = 'Couldn’t save this change on this device.'; }
}
function clear() {
    target.value = undefined;
    forecast.value = undefined;
    editing.value = true;
    city.value = error.value = '';
}
function forget() {
    changed = true;
    if (props.scope) forecasts.delete(props.scope);
    else savedCity.value = '';
    clear();
    void remember('');
}
function edit(value: string) {
    changed = true;
    target.value = undefined;
    editing.value = true;
    city.value = value;
}
function submit() {
    const name = city.value.trim();
    if (name) target.value = { name, save: true, deadline: 0 };
}

watch([() => props.scope, () => props.readScope], ([scope, readScope], _, cleanup) => {
    const key = scope ?? readScope;
    restoring.value = !!key;
    if (!key) return;
    const subscription = liveQuery(() => readMemory(key + ':weather')).subscribe({
        next(saved) {
            restoring.value = false;
            const name = typeof saved.city === 'string' ? saved.city : '';
            if (forecasts.get(key)?.name !== name) forecasts.delete(key);
            if (name === savedCity.value) return;
            savedCity.value = name;
            // A preview can have its own draft. Never replace typed input
            // with a late device read or a change from another pane.
            if (changed && (!scope || name)) return;
            clear();
            changed = false;
            city.value = name;
            if (name) {
                const saved = forecasts.get(key);
                const current = saved && saved.deadline > Date.now() ? saved : undefined;
                if (current) {
                    forecast.value = current.data;
                    editing.value = false;
                }
                target.value = { name, save: false, deadline: current?.deadline ?? 0 };
            }
        },
        error() { restoring.value = false; error.value = 'Couldn’t load the saved city on this device.'; },
    });
    cleanup(() => subscription.unsubscribe());
}, { immediate: true });

watch([active, target], ([shown, selection], _, cleanup) => {
    if (!shown || !selection) return;
    const { name, save, deadline } = selection;
    const controller = new AbortController();
    let cancelled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(load, Math.max(0, deadline - Date.now()));
    cleanup(() => {
        clearTimeout(timer);
        clearTimeout(timeout);
        cancelled = true;
        controller.abort();
        pending.value = false;
    });
    async function load() {
        timeout = setTimeout(() => controller.abort(), 12000);
        error.value = '';
        pending.value = true;
        try {
            const result = await getForecast(name, controller.signal);
            if (controller.signal.aborted || !active.value || selection !== target.value) return;
            if (!('current' in result) || !result.daily[0] || !Number.isFinite(result.current.temperature)) throw Error();
            forecast.value = result;
            editing.value = false;
            city.value = name;
            const deadline = Date.now() + 15 * 60_000;
            target.value = { name, save: false, deadline };
            if (props.scope) {
                forecasts.delete(props.scope);
                if (forecasts.size >= 32) forecasts.delete(forecasts.keys().next().value!);
                forecasts.set(props.scope, { name, deadline, data: result });
            }
            if (save) void remember(name);
        } catch (cause) {
            if (cancelled || !active.value || selection !== target.value) return;
            error.value = cause instanceof Error && cause.message === 'Ask for a more specific city'
                ? 'City not found. Try a nearby city.' : 'Weather unavailable. Try again.';
            editing.value = true;
            target.value = undefined;
        } finally {
            clearTimeout(timeout);
        }
    }
});
</script>

<template>
    <div :data-widget-pending="restoring || (!forecast && !!target) || undefined" class="weather mx-auto flex flex-col gap-3 rounded-2xl border px-4 py-3 text-left text-sm">
        <form v-if="editing" class="flex flex-col gap-1" @submit.prevent="submit">
            <div class="flex items-center gap-2">
                <UIcon name="i-lucide-cloud-sun" class="size-6 shrink-0 text-(--md-primary)" />
                <UInput :model-value="city" @update:model-value="edit(String($event))" class="min-w-0 flex-1" aria-label="Weather city" placeholder="Enter a city" maxlength="100" :disabled="pending" />
                <UButton type="submit" variant="soft" icon="i-lucide-arrow-right" aria-label="Show weather" :disabled="!city.trim()" :loading="pending" />
            </div>
            <div class="flex flex-wrap items-center justify-between gap-1 text-xs">
                <span class="opacity-70">Open-Meteo receives your city. Saved on this device only.</span>
                <button v-if="forecast || savedCity || pending" type="button" class="cursor-pointer underline" @click="forget">Forget city</button>
            </div>
        </form>
        <template v-else-if="forecast">
            <div class="flex flex-wrap items-start justify-between gap-1">
                <div>
                    <button type="button" class="flex cursor-pointer items-center gap-1 text-base font-bold" aria-label="Change weather city" @click="edit(city)">
                        {{ forecast.place }} <UIcon name="i-lucide-chevron-down" class="size-3" />
                    </button>
                    <div class="opacity-75">{{ forecast.current.summary }}</div>
                </div>
                <span class="text-xs opacity-65">Updated {{ forecast.current.time.slice(11, 16) }}</span>
            </div>
            <div class="flex flex-wrap items-center gap-4 tabular-nums">
                <WeatherMotion v-if="animated" :code="forecast.current.code" :day="forecast.isDay" />
                <div class="temperature text-[2.65rem] leading-none font-bold">
                    {{ Math.round(forecast.current.temperature) }}<span class="align-top text-base">°C</span>
                </div>
                <div v-if="forecast.daily[0]" class="min-w-32 flex-1 text-xs">
                    <div class="mb-2 opacity-80">Feels like {{ Math.round(forecast.current.feelsLike) }}°C</div>
                    <div class="flex items-center gap-2">
                        <span>L <b>{{ Math.round(forecast.daily[0].low) }}°</b></span>
                        <span class="temperature h-1.5 flex-1 rounded-full bg-current opacity-40" />
                        <span>H <b>{{ Math.round(forecast.daily[0].high) }}°</b></span>
                    </div>
                </div>
            </div>
            <a href="https://open-meteo.com/" target="_blank" rel="noopener noreferrer" class="self-end text-xs opacity-60">Open-Meteo</a>
        </template>
        <span v-if="error" role="status" class="text-xs">{{ error }}</span>
    </div>
</template>

<style scoped>
.weather {
    max-width: 36rem;
    --accent: color-mix(in srgb, var(--md-primary) 74%, var(--md-surface));
    border-color: var(--accent);
}
.temperature { color: var(--accent); }
</style>
