<script setup lang="ts">
/** The Mac app's own settings. The shell keeps them, so each switch shows what it says back. */
import { computed, onMounted, ref, useId } from 'vue';
import { useRouter } from 'vue-router';
import { useIcon } from '~/composables/useIcon';
import type { DesktopSettings, DesktopSettingsChange } from '../../../packages/agent-link/src/contract';
import { desktopBridge, SCREEN_HASH, SCREEN_PATH } from './shell';
import { useServer } from './useServer';

const bridge = desktopBridge();
const ids = useId();
const iconNext = useIcon('ui.chevron.down');
const settings = ref<DesktopSettings>();
const error = ref('');
const advanced = ref(false);
const router = useRouter();
const server = useServer();
const { host, inUse, doing, problem } = server;
const switchServer = () => router.push({ path: SCREEN_PATH, hash: SCREEN_HASH + 'server' });

async function apply(change?: DesktopSettingsChange) {
    if (!bridge) return false;
    error.value = '';
    try {
        settings.value = await bridge.settings(change);
        return true;
    } catch {
        error.value = change ? 'Couldn’t change that. Try again.' : 'Couldn’t read the settings.';
        return false;
    }
}
onMounted(() => void apply());

const switches = computed(() => [
    { key: 'startAtLogin' as const, label: 'Start OR3 when you log in', hint: '' },
    { key: 'keepAwake' as const, label: 'Stay awake while an agent works', hint: 'The screen can still turn off.' },
    {
        key: 'automaticUpdates' as const, label: 'Update automatically',
        hint: settings.value?.updateReady
            ? `Version ${settings.value.updateReady} installs when you restart OR3.`
            : 'Updates install when you restart OR3.',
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
            <section class="desktop-settings__server" :aria-labelledby="`${ids}-server`" :aria-busy="doing !== ''">
                <div class="desktop-settings__text">
                    <span :id="`${ids}-server`" class="desktop-settings__label">{{ inUse ? host : 'No account' }}</span>
                    <span class="desktop-settings__hint" role="status">
                        {{ doing === 'signing-in' ? 'Finish signing in in your browser.' : inUse ? 'Your OR3 server' : 'Sign in to see your OR3 workspace here.' }}
                    </span>
                    <span v-if="problem" role="alert" class="desktop-settings__error">{{ problem }}</span>
                </div>
                <div class="desktop-settings__actions">
                    <UButton v-if="doing === 'signing-in'" color="neutral" variant="ghost" data-cancel-sign-in @click="server.cancel()">Cancel</UButton>
                    <template v-else-if="inUse">
                        <UButton color="neutral" variant="ghost" data-forget-server :disabled="doing !== ''" @click="server.forget()">Remove</UButton>
                        <UButton color="neutral" variant="outline" data-switch-server :disabled="doing !== ''" @click="switchServer">Switch server</UButton>
                    </template>
                    <template v-else>
                        <UButton color="neutral" variant="ghost" data-switch-server :disabled="doing !== ''" @click="switchServer">Use your own server</UButton>
                        <UButton color="primary" variant="soft" data-sign-in :loading="doing === 'checking'" :disabled="doing !== ''" @click="server.signIn()">Sign in</UButton>
                    </template>
                </div>
            </section>
            <ul class="desktop-settings__list">
                <li v-for="item in switches" :key="item.key">
                    <label class="desktop-settings__text" :for="`${ids}-${item.key}-switch`">
                        <span :id="`${ids}-${item.key}`" class="desktop-settings__label">{{ item.label }}</span>
                        <span v-if="item.hint" :id="`${ids}-${item.key}-hint`" class="desktop-settings__hint">{{ item.hint }}</span>
                    </label>
                    <USwitch :id="`${ids}-${item.key}-switch`" :data-setting="item.key" :aria-labelledby="`${ids}-${item.key}`"
                        :aria-describedby="item.hint ? `${ids}-${item.key}-hint` : undefined" :model-value="settings[item.key]"
                        @update:model-value="apply({ [item.key]: $event })" />
                </li>
            </ul>

            <div>
                <UButton color="neutral" variant="ghost" class="desktop-settings__more w-full justify-between" data-advanced :aria-expanded="advanced"
                    :aria-controls="advanced ? `${ids}-advanced` : undefined" trailing :icon="iconNext"
                    :ui="{ trailingIcon: advanced ? 'rotate-180' : '' }" @click="advanced = !advanced">Advanced</UButton>
                <div v-if="advanced" :id="`${ids}-advanced`" class="desktop-settings__advanced">
                    <div class="desktop-settings__field">
                        <span class="desktop-settings__label">Connection provider</span>
                        <span class="desktop-settings__hint">{{ settings.provider }}</span>
                    </div>
                </div>
            </div>

            <p class="desktop-settings__version">OR3 {{ settings.appVersion }}</p>
        </template>
    </div>
</template>

<style scoped>
.desktop-settings { display: flex; flex-direction: column; gap: 1.25rem; color: var(--md-on-surface); }
.desktop-settings p { margin: 0; }
.desktop-settings__server { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.75rem 1rem; }
.desktop-settings__server .desktop-settings__label { overflow-wrap: anywhere; }
.desktop-settings__actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.desktop-settings__server .desktop-settings__text::after { content: none; }
.desktop-settings__list { margin: 0; padding: 0; list-style: none; }
.desktop-settings__list li { position: relative; display: flex; align-items: center; justify-content: space-between; gap: 1rem; padding: 0.875rem 0; border-bottom: var(--md-border-width) solid color-mix(in srgb, var(--md-border-color) 55%, transparent); }
.desktop-settings__list li:first-child { padding-top: 0; }
.desktop-settings__list li:hover { box-shadow: -0.5rem 0 var(--md-surface-hover), 0.5rem 0 var(--md-surface-hover); background: var(--md-surface-hover); }
.desktop-settings__text::after { content: ''; position: absolute; inset: 0; cursor: pointer; }
.desktop-settings__text { display: flex; flex-direction: column; min-width: 0; }
.desktop-settings__label { font-size: 0.9375rem; font-weight: 500; }
.desktop-settings__hint { font-size: 0.8125rem; line-height: 1.45; color: var(--md-on-surface-variant); }
.desktop-settings__advanced { display: flex; flex-direction: column; gap: 1.25rem; padding-top: 0.75rem; }
.desktop-settings__field { display: flex; flex-direction: column; gap: 0.25rem; }
.desktop-settings__error { font-size: 0.8125rem; color: var(--md-error); }
/* In the base layer so it beats the app's padding for every button on a phone. */
@layer base { .desktop-settings__more { padding-inline: 0 !important; } }
.desktop-settings__version { font-size: 0.75rem; color: var(--md-on-surface-variant); }
</style>
