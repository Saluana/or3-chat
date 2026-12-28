<script setup lang="ts">
/** The Mac app's own settings. The shell keeps them. A switch moves with the press, and back if the shell says no. */
import { computed, onMounted, ref, useId, watch } from 'vue';
import { useRouter } from 'vue-router';
import type { DesktopSettings, DesktopSettingsChange } from '../../../packages/agent-link/src/contract';
import { refocus } from '~/components/agents/link/refocus';
import { desktopBridge, screenRoute } from './shell';
import { useServer } from './useServer';
import '~/components/agents/agent-rows.css';

const emit = defineEmits<{ forgotten: [] }>();
const bridge = desktopBridge();
const ids = useId();
const settings = ref<DesktopSettings>();
const error = ref('');
const router = useRouter();
const server = useServer();
const { host, inUse, doing, problem } = server;
async function forget() {
    await server.forget();
    if (!inUse.value) emit('forgotten');
}
const section = ref<HTMLElement>();
/** Sign in turns into Cancel, and then into what can be done with the server. */
watch(doing, now => {
    if (now === 'signing-in') void refocus(section.value, '[data-cancel-sign-in]');
    else if (!now) void refocus(section.value, '[data-sign-in], [data-forget-server] + [data-switch-server]');
});
const switchServer = () => router.push(screenRoute('server'));

const requestingNotifications = ref(false);
let asked = 0;
async function apply(change?: DesktopSettingsChange) {
    if (!bridge || requestingNotifications.value) return false;
    requestingNotifications.value = change?.agentNotifications === true;
    error.value = '';
    const mine = ++asked;
    const before = settings.value;
    if (before && change) settings.value = { ...before, ...change };
    try {
        const saved = await bridge.settings(change);
        if (mine === asked) settings.value = saved;
        return true;
    } catch {
        if (asked !== mine) return false;
        const restored = change && await bridge.settings().catch(() => before);
        if (asked === mine) {
            settings.value = restored;
            error.value = change?.quickChat ? 'Couldn’t register ⌘⌥⇧A. Check whether another app uses it.'
                : change?.agentNotifications ? 'Allow OR3 in System Settings → Notifications, then try again.'
                : change ? 'Couldn’t change that. Try again.' : 'Couldn’t read the settings.';
        }
        return false;
    } finally {
        if (asked === mine) requestingNotifications.value = false;
    }
}
onMounted(() => void apply());

function chooseNotifications(event: Event) {
    const value = (event.target as HTMLSelectElement).value;
    if (value === 'never' || value === 'long' || value === 'always') void apply({ replyNotifications: value });
}
const switches = computed(() => [
    { key: 'startAtLogin' as const, label: 'Start OR3 when you log in' },
    ...(settings.value && settings.value.quickChat === undefined ? [] : [
        { key: 'quickChat' as const, label: 'New agent chat from anywhere (⌘⌥⇧A)' },
    ]),
    { key: 'keepAwake' as const, label: 'Stay awake while an agent works' },
    {
        key: 'automaticUpdates' as const, label: 'Update automatically',
        hint: settings.value?.updateReady && `Version ${settings.value.updateReady} installs when you restart OR3.`,
    },
    ...(settings.value && settings.value.agentNotifications === undefined ? [] : [
        { key: 'agentNotifications' as const, label: 'Agent notifications', hint: 'Get alerts for questions and approval requests.' },
    ]),
    ...(settings.value?.agentNotifications === false || settings.value?.notificationDetails === undefined ? [] : [
        { key: 'notificationDetails' as const, label: 'Include agent and chat names in notifications' },
    ]),
]);
</script>

<template>
    <div class="desktop-settings">
        <p v-if="error" role="alert" class="desktop-settings__error">
            {{ error }}
            <UButton v-if="!settings" color="neutral" variant="link" class="px-1" @click="apply()">Try again</UButton>
        </p>
        <template v-if="settings || !error">
            <section ref="section" class="desktop-settings__server" :aria-labelledby="`${ids}-server`" :aria-busy="doing !== ''">
                <div class="desktop-settings__text">
                    <span :id="`${ids}-server`" class="desktop-settings__label">{{ inUse ? host : 'No account' }}</span>
                    <span v-if="doing === 'signing-in'" class="desktop-settings__hint" role="status">Continue in your browser.</span>
                    <span v-if="problem" role="alert" class="desktop-settings__error">{{ problem }}</span>
                </div>
                <div class="desktop-settings__actions">
                    <UButton v-if="doing === 'signing-in'" color="neutral" variant="ghost" data-cancel-sign-in @click="server.cancel()">Cancel</UButton>
                    <template v-else-if="inUse">
                        <UButton color="neutral" variant="ghost" data-forget-server :disabled="doing !== ''" @click="forget">Remove</UButton>
                        <UButton color="neutral" variant="outline" data-switch-server :disabled="doing !== ''" @click="switchServer">Switch server</UButton>
                    </template>
                    <template v-else>
                        <UButton color="neutral" variant="ghost" data-switch-server :disabled="doing !== ''" @click="switchServer">Use your own server</UButton>
                        <UButton color="primary" variant="soft" data-sign-in :loading="doing === 'checking'" :disabled="doing !== ''" @click="server.signIn()">Sign in</UButton>
                    </template>
                </div>
            </section>
            <ul class="desktop-settings__list">
                <li v-for="item in switches" :key="item.key" :class="{ 'agent-wide-row': settings }">
                    <label class="desktop-settings__text" :for="`${ids}-${item.key}-switch`">
                        <span :id="`${ids}-${item.key}`" class="desktop-settings__label">{{ item.label }}</span>
                        <span v-if="item.hint" :id="`${ids}-${item.key}-hint`" class="desktop-settings__hint">{{ item.hint }}</span>
                    </label>
                    <!-- Its place is kept while the settings are read, so nothing moves. -->
                    <USwitch :id="`${ids}-${item.key}-switch`" :class="{ invisible: !settings }" :disabled="!settings || requestingNotifications" :data-setting="item.key" :aria-labelledby="`${ids}-${item.key}`"
                        :aria-describedby="item.hint ? `${ids}-${item.key}-hint` : undefined" :model-value="settings?.[item.key] === true"
                        @update:model-value="apply({ [item.key]: $event })" />
                </li>
                <li v-if="settings?.agentNotifications !== false && settings?.replyNotifications !== undefined">
                    <label class="desktop-settings__label" :for="`${ids}-notifications`">Notify me about replies</label>
                    <select :id="`${ids}-notifications`" class="desktop-settings__select" :class="{ invisible: !settings }"
                        data-setting="replyNotifications" :disabled="!settings || requestingNotifications" :value="settings?.replyNotifications ?? 'long'"
                        @change="chooseNotifications">
                        <option value="always">Every reply</option>
                        <option value="long">Replies taking 2+ minutes</option>
                        <option value="never">Never</option>
                    </select>
                </li>
            </ul>

            <p class="desktop-settings__version">{{ settings ? `OR3 ${settings.appVersion}` : '\u00a0' }}</p>
        </template>
    </div>
</template>

<style scoped>
.desktop-settings { display: flex; flex-direction: column; gap: 1.25rem; color: var(--md-on-surface); }
.desktop-settings p { margin: 0; }
.desktop-settings__server { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.75rem 1rem; }
.desktop-settings__server .desktop-settings__label { overflow-wrap: anywhere; }
.desktop-settings__select { min-height: 2.25rem; max-width: 55%; appearance: auto; color: inherit; background: var(--md-surface); font-size: 0.875rem; }
.desktop-settings__actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.desktop-settings__list { margin: 0; padding: 0; list-style: none; }
.desktop-settings__list li { display: flex; align-items: center; justify-content: space-between; gap: 1rem; min-height: 3.25rem; padding-block: 0.625rem; }
.desktop-settings__list :deep([data-slot='base'][data-state='unchecked']) {
    padding: 1px;
    background: color-mix(in srgb, var(--md-on-surface) 16%, var(--md-surface));
    border: 1px solid color-mix(in srgb, var(--md-on-surface) 48%, var(--md-surface));
}
/* On its own, so the row's round corners don't bend it. */
.desktop-settings__list, .desktop-settings__list li { position: relative; }
.desktop-settings__list::before, .desktop-settings__list li::before { content: ''; position: absolute; inset: auto 0 0; border-bottom: var(--md-border-width) solid color-mix(in srgb, var(--md-border-color) 55%, transparent); }
.desktop-settings__list::before { inset: 0 0 auto; }
.agent-wide-row .desktop-settings__text::after { content: ''; position: absolute; inset: 0; cursor: pointer; }
.desktop-settings__text { display: flex; flex-direction: column; min-width: 0; }
.desktop-settings__label { font-size: 0.9375rem; font-weight: 500; }
.desktop-settings__hint { font-size: 0.8125rem; line-height: 1.45; color: var(--md-on-surface-variant); }
.desktop-settings__error { font-size: 0.8125rem; color: color-mix(in srgb, var(--md-error) 76%, var(--md-on-surface)); }
.desktop-settings__version { font-size: 0.75rem; color: var(--md-on-surface-variant); }
</style>
