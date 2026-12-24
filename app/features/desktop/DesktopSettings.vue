<script setup lang="ts">
/** The Mac app's own settings. The shell keeps them, so each switch shows what it says back. */
import { computed, onMounted, ref, useId } from 'vue';
import { useIcon } from '~/composables/useIcon';
import type { DesktopSettings, DesktopSettingsChange } from '../../../packages/agent-link/src/contract';
import { desktopBridge } from './shell';

const bridge = desktopBridge();
const ids = useId();
const iconNext = useIcon('ui.chevron.down');
const settings = ref<DesktopSettings>();
const error = ref('');
const advanced = ref(false);
const site = ref('');
const siteError = ref('');

async function apply(change?: DesktopSettingsChange) {
    if (!bridge) return false;
    error.value = '';
    try {
        settings.value = await bridge.settings(change);
        site.value = settings.value.siteOrigin;
        return true;
    } catch {
        error.value = change ? 'Couldn’t change that. Try again.' : 'Couldn’t read the settings. Try again.';
        return false;
    }
}
onMounted(() => void apply());

async function saveSite() {
    siteError.value = '';
    let origin: string;
    try {
        const text = site.value.trim();
        const url = new URL(text.includes('://') ? text : `https://${text}`);
        // Plain http only for a copy of OR3 running on this Mac.
        const local = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
        if (url.protocol !== 'https:' && !local) throw new Error('not https');
        origin = url.origin;
    } catch {
        siteError.value = 'Use an address like https://chat.example.com.';
        return;
    }
    if (origin !== settings.value?.siteOrigin) await apply({ siteOrigin: origin });
    else site.value = origin;
}

const switches = computed(() => [
    { key: 'startAtLogin' as const, label: 'Start OR3 when you log in', hint: '' },
    { key: 'keepAwake' as const, label: 'Stay awake while an agent works', hint: 'The screen can still turn off.' },
    {
        key: 'automaticUpdates' as const, label: 'Update automatically',
        hint: settings.value?.updateReady
            ? `Version ${settings.value.updateReady} installs when you restart OR3.`
            : 'Updates wait for a restart and never stop a working agent.',
    },
]);
</script>

<template>
    <div class="desktop-settings">
        <p v-if="error" role="alert" class="desktop-settings__error">
            {{ error }}
            <UButton v-if="!settings" color="neutral" variant="link" class="px-1" @click="apply()">Try again</UButton>
        </p>
        <template v-if="settings">
            <ul class="desktop-settings__list">
                <li v-for="item in switches" :key="item.key">
                    <span class="desktop-settings__text">
                        <span :id="`${ids}-${item.key}`" class="desktop-settings__label">{{ item.label }}</span>
                        <span v-if="item.hint" :id="`${ids}-${item.key}-hint`" class="desktop-settings__hint">{{ item.hint }}</span>
                    </span>
                    <USwitch :data-setting="item.key" :aria-labelledby="`${ids}-${item.key}`"
                        :aria-describedby="item.hint ? `${ids}-${item.key}-hint` : undefined" :model-value="settings[item.key]"
                        @update:model-value="apply({ [item.key]: $event })" />
                </li>
            </ul>

            <div>
                <UButton color="neutral" variant="ghost" class="-ms-2.5" data-advanced :aria-expanded="advanced"
                    :aria-controls="advanced ? `${ids}-advanced` : undefined" trailing :icon="iconNext"
                    :ui="{ trailingIcon: advanced ? 'rotate-180' : '' }" @click="advanced = !advanced">Advanced</UButton>
                <div v-if="advanced" :id="`${ids}-advanced`" class="desktop-settings__advanced">
                    <div class="desktop-settings__field">
                        <span class="desktop-settings__label">Connection provider</span>
                        <span class="desktop-settings__hint">{{ settings.provider }}, the only one for now.</span>
                    </div>
                    <form class="desktop-settings__field" novalidate @submit.prevent="saveSite">
                        <label :for="`${ids}-site`" class="desktop-settings__label">OR3 site</label>
                        <span :id="`${ids}-site-hint`" class="desktop-settings__hint">Where your other devices open OR3.</span>
                        <UInput :id="`${ids}-site`" v-model="site" type="url" inputmode="url" autocomplete="off" spellcheck="false"
                            :aria-describedby="`${ids}-site-hint`" :aria-invalid="siteError ? true : undefined"
                            class="w-full max-w-sm" @blur="saveSite" />
                        <span v-if="siteError" role="alert" class="desktop-settings__error">{{ siteError }}</span>
                    </form>
                </div>
            </div>

            <p class="desktop-settings__version">OR3 {{ settings.appVersion }}</p>
        </template>
    </div>
</template>

<style scoped>
.desktop-settings { display: flex; flex-direction: column; gap: 1.25rem; color: var(--md-on-surface); }
.desktop-settings p { margin: 0; }
.desktop-settings__list { margin: 0; padding: 0; list-style: none; }
.desktop-settings__list li { display: flex; align-items: center; justify-content: space-between; gap: 1rem; padding: 0.875rem 0; border-bottom: var(--md-border-width) solid color-mix(in srgb, var(--md-border-color) 55%, transparent); }
.desktop-settings__list li:first-child { padding-top: 0; }
.desktop-settings__text { display: flex; flex-direction: column; min-width: 0; }
.desktop-settings__label { font-size: 0.9375rem; font-weight: 500; }
.desktop-settings__hint { font-size: 0.8125rem; line-height: 1.45; color: var(--md-on-surface-variant); }
.desktop-settings__advanced { display: flex; flex-direction: column; gap: 1.25rem; padding-top: 0.75rem; }
.desktop-settings__field { display: flex; flex-direction: column; gap: 0.25rem; }
.desktop-settings__error { font-size: 0.8125rem; color: var(--md-error); }
.desktop-settings__version { font-size: 0.75rem; color: var(--md-on-surface-variant); }
</style>
