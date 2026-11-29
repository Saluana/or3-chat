<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import DashboardListRow from '~/components/dashboard/DashboardListRow.vue';
import { DASHBOARD_SUBPAGE_KEY } from '~/core/dashboard/dashboard-navigation-types';
import { useConnectors, type ConnectorTestStatus } from '~/composables/connectors/useConnectors';
import { useIcon } from '~/composables/useIcon';
import ConnectorKeyForm from './ConnectorKeyForm.vue';
import { connectorCheckMessage, connectorErrorMessage, connectorLastUsed, connectorStatusBadge, savedSignInsFirst } from './connector-status';
import { connectorActionCopy, isMicrosoftLearn, microsoftLearn } from '~/utils/connectors/preset';

type Connector = ReturnType<typeof useConnectors>['connectors']['value'][number];

const connectorsApi = useConnectors();
const { supported, ready, error, connectors, cloudMode, canManage } = connectorsApi;
const displayConnectors = computed(() => savedSignInsFirst<Connector>(connectors.value));
const offerPreset = computed(() => canManage.value && !cloudMode.value && !connectors.value.some(isMicrosoftLearn));
const signInError = ref('');
onMounted(() => {
    if (!cloudMode.value) return;
    void connectorsApi.reloadCloudConnectors();
    const outcome = new URLSearchParams(location.search).get('connector-sign-in');
    if (outcome === 'incomplete') signInError.value = 'Sign-in didn’t finish. Try again.';
    if (outcome === 'vault-unavailable') signInError.value = 'Saved sign-ins are temporarily unavailable. Try again.';
});
const backIcon = useIcon('ui.chevron.left');
const formId = useId();
const addRowId = `${formId}-add`;
const cardId = (id: string) => `${formId}-connector-${id}`;

// The dashboard shell owns the title and back link while a form is open.
const subpage = inject(DASHBOARD_SUBPAGE_KEY, null);
const view = ref<'list' | 'add'>('list');
watch(view, current => {
    if (subpage) subpage.value = current === 'add' ? { title: 'Add a custom connector', back: () => void cancelAdd() } : null;
});
onBeforeUnmount(() => {
    if (subpage) subpage.value = null;
});

const rowErrors = ref<Record<string, string>>({});
const rowNotes = ref<Record<string, string>>({});
const confirmingRemove = ref<string | null>(null);

function setRowError(id: string, message: string) {
    rowErrors.value = { ...rowErrors.value, [id]: message };
}

function setRowNote(id: string, message: string) {
    rowNotes.value = { ...rowNotes.value, [id]: message };
}

async function run(id: string, action: () => unknown, fallback: string) {
    setRowError(id, '');
    setRowNote(id, '');
    try {
        await action();
    } catch (caught) {
        setRowError(id, connectorErrorMessage(caught, fallback));
    }
}

// A disconnected connector keeps its badge after a check, so the card says how the check went.
function test(connector: Connector) {
    return run(connector.id, async () => {
        const status = await connectorsApi.testConnector(connector.id, { revision: connector.revision });
        if (!status || connector.cloud || connector.status !== 'disconnected') return;
        setRowNote(connector.id, status === 'ready'
            ? `${connector.name} passed the check. Reconnect it to use it in chat.`
            : connectorCheckMessage(status, connector.name, false));
    }, `Couldn’t test ${connector.name}. Try again.`);
}

function toggleAction(connector: Connector, name: string, on: boolean) {
    const names = on ? [...connector.selectedActions, name] : connector.selectedActions.filter(item => item !== name);
    return run(connector.id, () => connectorsApi.setSelectedActions(connector.id, names, connector.revision), 'Couldn’t save this choice. Try again.');
}

function disconnect(connector: Connector) {
    return run(connector.id, () => connectorsApi.disconnect(connector.id, connector.revision), `Couldn’t disconnect ${connector.name}. Try again.`);
}

async function remove(connector: Connector) {
    await run(connector.id, () => connectorsApi.removeConnector(connector.id, connector.revision), `Couldn’t remove ${connector.name}. Try again.`);
    confirmingRemove.value = null;
}

/** A check note matters only while the badge still says Disconnected. */
function rowNote(connector: Connector) {
    return connector.status === 'disconnected' ? rowNotes.value[connector.id] ?? '' : '';
}

/** Explains a lasting problem once; key entry and test results speak for themselves. */
function hint(connector: Connector) {
    if (connector.status === 'incompatible' || connector.status === 'temporary-failure')
        return connectorCheckMessage(connector.status, connector.name, false);
    return '';
}

function showKeyForm(connector: Connector) {
    return !connector.disconnectPending && (connector.status === 'needs-key' || connector.status === 'disconnected'
        || connector.status === 'sign-in-expired');
}

function canDisconnect(connector: Connector) {
    return connector.disconnectPending || (connector.cloud ? !!connector.grant : connector.status !== 'disconnected');
}

/** Cloud members can't remove a workspace connector, so their card may have nothing to manage. */
function showFooter(connector: Connector) {
    return confirmingRemove.value === connector.id || canDisconnect(connector) || !connector.cloud;
}

function showActions(connector: Connector) {
    return canManage.value && connector.compatibility === 'compatible' && connector.actions.length > 0;
}

// Add a custom connector: describe it, confirm trust, then connect (save and check) in one step.
const draft = ref({ name: '', url: '', auth: 'none' as 'none' | 'key', key: '', clientId: '', issuer: '', trusted: false });
const authOptions = [
    { label: 'No key needed', value: 'none' },
    { label: 'Use a key', value: 'key' },
];
const showSignInSettings = ref(false);
const addedId = ref<string | null>(null);
const addMessage = ref('');
const addBusy = ref(false);
const added = computed(() => connectors.value.find(item => item.id === addedId.value));
const canSubmit = computed(() => !!draft.value.name.trim() && !!draft.value.url.trim() && draft.value.trusted && !addBusy.value
    && (draft.value.auth === 'none' || cloudMode.value || !!draft.value.key.trim() || keyVerified));
const submitLabel = computed(() => cloudMode.value ? 'Add' : 'Connect');
const submitAriaLabel = computed(() => draft.value.name.trim() ? `${submitLabel.value} ${draft.value.name.trim()}` : undefined);
// A check applies only to the fields it was started with: editing or leaving the form discards it.
let addSession = 0;
let draftEdits = 0;
// After a failed keyed check, retests reuse this tab's key until the field is edited.
let keyEdited = false;
let keyVerified = false;

let returnToPreset = false;
async function openAdd(preset = false) {
    returnToPreset = preset;
    addSession++;
    draft.value = { name: preset ? microsoftLearn.name : '', url: preset ? microsoftLearn.url : '', auth: 'none', key: '',
        clientId: '', issuer: '', trusted: false };
    showSignInSettings.value = false;
    addedId.value = null;
    addMessage.value = '';
    addBusy.value = false;
    keyEdited = false;
    keyVerified = false;
    view.value = 'add';
    await nextTick();
    document.getElementById(`${formId}-${preset ? 'trust' : 'name'}`)?.focus();
}

async function closeAdd(focusId?: string) {
    addSession++;
    view.value = 'list';
    await nextTick();
    document.getElementById(focusId ?? (returnToPreset && offerPreset.value ? formId + '-preset' : addRowId))?.focus();
}

/** A connector that failed its check stays listed with its state, so it can be retried or removed. */
function cancelAdd() {
    return closeAdd(added.value ? cardId(added.value.id) : undefined);
}

watch(cloudMode, () => {
    if (view.value === 'add') void closeAdd();
});

function editDraft() {
    draftEdits++;
    addMessage.value = '';
}

function editKey() {
    keyEdited = true;
    editDraft();
}

async function submitDraft() {
    if (!canSubmit.value) return;
    if (cloudMode.value) {
        const session = addSession;
        addBusy.value = true;
        addMessage.value = '';
        try {
            await connectorsApi.addCloudConnector({ name: draft.value.name, url: draft.value.url,
                clientId: draft.value.clientId.trim() || undefined, issuer: draft.value.issuer.trim() || undefined });
            if (session === addSession) await closeAdd();
        } catch (caught) {
            if (session === addSession) addMessage.value = connectorErrorMessage(caught, 'Couldn’t add this connector. Try again.');
        } finally {
            if (session === addSession) addBusy.value = false;
        }
        return;
    }
    const session = addSession;
    const edits = draftEdits;
    const current = () => session === addSession && edits === draftEdits;
    addBusy.value = true;
    addMessage.value = '';
    const name = draft.value.name.trim();
    // "No key needed" checks anonymously; an untouched empty key field reuses the verified key.
    const key = draft.value.auth === 'none' ? '' : draft.value.key.trim() || keyEdited ? draft.value.key : undefined;
    try {
        // Retrying after an edit updates the connector this form already created.
        const settings = { name: draft.value.name, url: draft.value.url, key };
        const id = added.value
            ? await connectorsApi.saveConnector({ ...settings, id: added.value.id, revision: added.value.revision })
            : connectorsApi.saveConnector(settings);
        if (session !== addSession) return;
        addedId.value = id;
        const status = await connectorsApi.testConnector(id, { key, revision: added.value?.revision });
        if (!current()) return;
        const triedKey = key === undefined ? keyVerified : Boolean(key.trim());
        keyVerified = status === 'ready' && triedKey;
        // A deliberately cleared key stays cleared until a keyed check succeeds.
        if (keyVerified) keyEdited = false;
        if (status === 'ready') {
            draft.value.key = '';
            await closeAdd(cardId(id));
            return;
        }
        if (status === 'needs-key' && draft.value.auth === 'none') draft.value.auth = 'key';
        addMessage.value = connectorCheckMessage(status, name, triedKey);
    } catch (caught) {
        if (current()) addMessage.value = connectorErrorMessage(caught, `Couldn’t connect ${name}. Try again.`);
    } finally {
        if (session === addSession) addBusy.value = false;
    }
}
</script>

<template>
    <div class="dashboard-page-frame connectors-page text-sm">
        <p v-if="!ready" class="supporting-text opacity-70" role="status">Loading connectors…</p>
        <p v-else-if="!supported" class="supporting-text">Connectors aren’t available on this site yet.</p>

        <template v-else-if="view === 'list'">
            <p v-if="error || signInError" class="dashboard-list-footnote text-error" role="alert">{{ error || signInError }}</p>
            <section v-if="connectors.length" class="dashboard-list-group connectors-cards" aria-label="Your connectors">
                <div
                    v-for="connector in displayConnectors"
                    :id="cardId(connector.id)"
                    :key="connector.id"
                    class="dashboard-list connectors-card"
                    role="group"
                    :aria-label="connector.name"
                    tabindex="-1"
                >
                    <DashboardListRow static icon="i-lucide-plug" :label="connector.name">
                        <span class="connectors-meta">
                            <span v-if="connector.account">Signed in as {{ connector.account }}</span>
                            <time
                                v-if="connector.lastUsedAt"
                                :datetime="new Date(connector.lastUsedAt).toISOString()"
                                :title="new Date(connector.lastUsedAt).toLocaleString()"
                            >{{ connectorLastUsed(connector.lastUsedAt) }}</time>
                            <span v-else>Not used yet</span>
                        </span>
                        <template #trailing>
                            <span class="connectors-row-actions">
                                <span role="status" class="connectors-state" :data-tone="connectorStatusBadge[connector.status].color">
                                    <span class="connectors-state-dot" aria-hidden="true" />{{ connectorStatusBadge[connector.status].label }}
                                </span>
                                <UButton
                                    :disabled="connector.cloud && ((!connector.grant && connector.status !== 'vault-unavailable') || connector.disconnectPending || connector.status === 'sign-in-expired')"
                                    size="sm"
                                    color="neutral"
                                    variant="outline"
                                    label="Test"
                                    :aria-label="`Test ${connector.name}`"
                                    :loading="connector.testing"
                                    @click="test(connector)"
                                />
                            </span>
                        </template>
                    </DashboardListRow>

                    <div v-if="hint(connector) || rowNote(connector) || showKeyForm(connector)" class="connectors-card-section">
                        <p v-if="hint(connector)" class="connectors-hint">{{ hint(connector) }}</p>
                        <ConnectorKeyForm v-if="showKeyForm(connector)" :connector="connector" />
                    </div>
                    <p role="status" class="connectors-hint connectors-note" :class="{ 'sr-only': !rowNote(connector) }">
                        {{ rowNote(connector) }}
                    </p>

                    <div
                        v-if="showActions(connector)"
                        class="connectors-card-section connectors-actions"
                        role="group"
                        :aria-labelledby="`${cardId(connector.id)}-actions`"
                    >
                        <p :id="`${cardId(connector.id)}-actions`" class="connectors-caption">What people can use in chat</p>
                        <label
                            v-for="action in connector.actions"
                            :key="action.name"
                            class="connectors-action"
                        >
                            <span class="connectors-action-text">
                                <span class="connectors-action-label">{{ connectorActionCopy(connector, action).label }}</span>
                                <span v-if="connectorActionCopy(connector, action).description" class="connectors-action-description">
                                    {{ connectorActionCopy(connector, action).description }}
                                </span>
                            </span>
                            <USwitch
                                :model-value="connector.selectedActions.includes(action.name)"
                                :aria-label="connectorActionCopy(connector, action).label"
                                @update:model-value="(on: boolean) => toggleAction(connector, action.name, on)"
                            />
                        </label>
                    </div>

                    <p v-if="rowErrors[connector.id]" class="connectors-card-error" role="alert">{{ rowErrors[connector.id] }}</p>

                    <div v-if="showFooter(connector)" class="connectors-card-footer">
                        <template v-if="confirmingRemove === connector.id">
                            <span class="connectors-hint connectors-confirm">Remove {{ connector.name }} from this device?</span>
                            <UButton size="sm" color="neutral" variant="ghost" label="Cancel" @click="confirmingRemove = null" />
                            <UButton size="sm" color="error" variant="soft" :label="`Remove ${connector.name}`" @click="remove(connector)" />
                        </template>
                        <template v-else>
                            <UButton
                                v-if="canDisconnect(connector)"
                                size="sm"
                                color="neutral"
                                variant="ghost"
                                icon="i-lucide-unplug"
                                :label="connector.disconnectPending ? 'Retry disconnecting' : 'Disconnect'"
                                :aria-label="connector.disconnectPending ? `Retry disconnecting ${connector.name}` : `Disconnect ${connector.name}`"
                                @click="disconnect(connector)"
                            />
                            <UButton
                                v-if="!connector.cloud"
                                size="sm"
                                color="error"
                                variant="ghost"
                                icon="i-lucide-trash-2"
                                label="Remove"
                                :aria-label="`Remove ${connector.name}`"
                                @click="confirmingRemove = connector.id"
                            />
                        </template>
                    </div>
                </div>
            </section>

            <section v-if="offerPreset" class="dashboard-list-group" aria-labelledby="connectors-suggested-heading">
                <h3 id="connectors-suggested-heading" class="dashboard-list-heading">Suggested</h3>
                <div class="dashboard-list">
                    <DashboardListRow
                        :id="formId + '-preset'"
                        icon="i-lucide-book-open"
                        :label="microsoftLearn.task"
                        :description="microsoftLearn.name"
                        @click="openAdd(true)"
                    />
                </div>
            </section>

            <section v-if="canManage" class="dashboard-list-group" aria-labelledby="connectors-advanced-heading">
                <h3 id="connectors-advanced-heading" class="dashboard-list-heading">Advanced</h3>
                <div class="dashboard-list">
                    <DashboardListRow
                        :id="addRowId"
                        icon="i-lucide-plus"
                        label="Add a custom connector"
                        description="Connect a service by its web address"
                        @click="openAdd()"
                    />
                </div>
            </section>
        </template>

        <form v-else class="connectors-form" novalidate aria-label="Add a custom connector" @submit.prevent="submitDraft">
            <UButton v-if="!subpage" color="neutral" variant="link" class="self-start" :icon="backIcon" label="Connectors" @click="cancelAdd" />

            <div class="dashboard-list connectors-form-card">
                <div class="connectors-field">
                    <label :for="`${formId}-name`" class="connectors-label">Name</label>
                    <UInput
                        :id="`${formId}-name`"
                        v-model="draft.name"
                        placeholder="Team Notes"
                        :maxlength="120"
                        autocomplete="off"
                        @update:model-value="editDraft"
                    />
                </div>
                <div class="connectors-field">
                    <label :for="`${formId}-url`" class="connectors-label">Web address</label>
                    <UInput
                        :id="`${formId}-url`"
                        v-model="draft.url"
                        type="url"
                        inputmode="url"
                        placeholder="https://notes.example.com/connect"
                        autocomplete="off"
                        spellcheck="false"
                        :aria-describedby="`${formId}-url-note`"
                        @update:model-value="editDraft"
                    />
                    <p :id="`${formId}-url-note`" class="connectors-hint">The address the service gives you for connecting apps.</p>
                </div>

                <fieldset v-if="!cloudMode" class="connectors-field">
                    <legend class="connectors-label">Sign-in</legend>
                    <URadioGroup
                        v-model="draft.auth"
                        :items="authOptions"
                        orientation="horizontal"
                        variant="card"
                        indicator="hidden"
                        class="connectors-auth"
                        @update:model-value="editDraft"
                    />
                    <template v-if="draft.auth === 'key'">
                        <label :for="`${formId}-key`" class="sr-only">Key</label>
                        <UInput
                            :id="`${formId}-key`"
                            v-model="draft.key"
                            type="password"
                            autocomplete="off"
                            spellcheck="false"
                            placeholder="Paste the key"
                            :aria-describedby="`${formId}-key-note`"
                            @update:model-value="editKey"
                        />
                        <p :id="`${formId}-key-note`" class="connectors-hint">
                            Kept only while this tab is open. After a reload, you’ll enter it again.
                        </p>
                    </template>
                </fieldset>

                <div v-else class="connectors-field">
                    <span class="connectors-label">Sign-in</span>
                    <p class="connectors-hint">Each person signs in with their own account after you add it.</p>
                    <UButton
                        color="neutral"
                        variant="link"
                        class="self-start px-0"
                        :trailing-icon="showSignInSettings ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
                        label="Sign-in settings"
                        :aria-expanded="showSignInSettings"
                        :aria-controls="`${formId}-sign-in`"
                        @click="showSignInSettings = !showSignInSettings"
                    />
                    <div v-show="showSignInSettings" :id="`${formId}-sign-in`" class="connectors-field">
                        <label :for="`${formId}-client`" class="connectors-label">Sign-in client ID <span class="font-normal opacity-70">(optional)</span></label>
                        <UInput :id="`${formId}-client`" v-model="draft.clientId" autocomplete="off" spellcheck="false" />
                        <template v-if="draft.clientId.trim()">
                            <label :for="`${formId}-issuer`" class="connectors-label">Sign-in web address <span class="font-normal opacity-70">(if different)</span></label>
                            <UInput :id="`${formId}-issuer`" v-model="draft.issuer" type="url" autocomplete="off" spellcheck="false" />
                        </template>
                    </div>
                </div>
            </div>

            <div class="connectors-trust">
                <UIcon name="i-lucide-shield-alert" class="connectors-trust-icon" aria-hidden="true" />
                <div class="connectors-trust-body">
                    <p class="connectors-trust-title">Only connect services you trust</p>
                    <p class="connectors-hint">
                        A connected service sees what the assistant sends it, and its replies could try to steer the
                        assistant. Anything that changes data still asks you first.
                    </p>
                    <UCheckbox
                        :id="`${formId}-trust`"
                        v-model="draft.trusted"
                        label="I trust this service"
                        class="connectors-trust-check"
                        :ui="{ base: 'app-modal-row-target' }"
                    />
                </div>
            </div>

            <p v-if="addMessage" role="alert" class="connectors-card-error">{{ addMessage }}</p>

            <div class="connectors-form-footer">
                <UButton color="neutral" variant="ghost" label="Cancel" @click="cancelAdd" />
                <UButton
                    type="submit"
                    :label="submitLabel"
                    :aria-label="submitAriaLabel"
                    :loading="addBusy"
                    :disabled="!canSubmit"
                />
            </div>
        </form>
    </div>
</template>

<style scoped>
.connectors-cards {
    gap: 14px;
}

.connectors-card:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary));
    outline-offset: 2px;
}

.connectors-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0 6px;
    color: var(--md-on-surface-variant, var(--md-on-surface));
    font-size: 13px;
    line-height: 19px;
}

.connectors-meta > * + *::before {
    content: '·';
    margin-inline-end: 6px;
}

.connectors-row-actions {
    display: flex;
    flex-shrink: 0;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 10px;
    max-width: 100%;
}

.connectors-state {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--md-on-surface-variant, var(--md-on-surface));
    font-size: 13px;
    line-height: 18px;
}

.connectors-state-dot {
    flex-shrink: 0;
    width: 8px;
    height: 8px;
    border-radius: 999px;
    background: var(--connectors-tone);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--connectors-tone) 18%, transparent);
}

.connectors-state[data-tone='success'] { --connectors-tone: var(--md-success, #2f8f4e); }
.connectors-state[data-tone='warning'] { --connectors-tone: var(--md-warning, #b7791f); }
.connectors-state[data-tone='error'] { --connectors-tone: var(--md-error, #c0392b); }

.connectors-card-section {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px 18px 14px;
    border-top: var(--md-border-width, 1px) solid var(--md-border-color);
}

.connectors-note:not(.sr-only) {
    padding: 0 18px 12px;
}

.connectors-caption {
    color: var(--md-on-surface-variant, var(--md-on-surface));
    font-size: 12px;
    font-weight: 500;
    letter-spacing: 0.01em;
    line-height: 18px;
}

.connectors-actions {
    gap: 0;
    padding-bottom: 4px;
}

.connectors-actions .connectors-caption {
    padding-bottom: 4px;
}

.connectors-action {
    display: flex;
    align-items: center;
    gap: 16px;
    min-height: 48px;
    padding: 8px 0;
    cursor: pointer;
}

.connectors-action + .connectors-action {
    border-top: var(--md-border-width, 1px) solid var(--md-border-color);
}

.connectors-action-text {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
}

.connectors-action-label {
    color: var(--md-on-surface);
    font-size: 14px;
    line-height: 20px;
    overflow-wrap: anywhere;
}

.connectors-action-description {
    display: -webkit-box;
    overflow: hidden;
    color: var(--md-on-surface-variant, var(--md-on-surface));
    font-size: 12px;
    line-height: 17px;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
}

.connectors-card-footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 4px;
    padding: 8px 10px;
    border-top: var(--md-border-width, 1px) solid var(--md-border-color);
}

.connectors-confirm {
    flex: 1 1 100%;
    padding-inline: 8px;
    text-align: right;
}

.connectors-hint {
    color: var(--md-on-surface-variant, var(--md-on-surface));
    font-size: 12px;
    line-height: 18px;
}

.connectors-card-error {
    padding: 0 18px 10px;
    color: var(--md-error);
    font-size: 12px;
    line-height: 18px;
}

/* Add a custom connector */
.connectors-form {
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
}

.connectors-form .connectors-card-error {
    padding: 0 4px;
}

.connectors-form-card {
    gap: 18px;
    padding: 18px;
}

.connectors-field {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
    margin: 0;
    padding: 0;
    border: 0;
}

.connectors-label {
    padding: 0;
    color: var(--md-on-surface);
    font-size: 13px;
    font-weight: 500;
    line-height: 18px;
}

.connectors-auth :deep([data-slot='fieldset']) {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
}

.connectors-trust {
    display: flex;
    gap: 12px;
    padding: 14px 16px;
    background: color-mix(in srgb, var(--md-warning, #b7791f) 7%, var(--md-surface));
    border: var(--md-border-width, 1px) solid color-mix(in srgb, var(--md-warning, #b7791f) 30%, var(--md-border-color));
    border-radius: var(--md-border-radius-large, var(--md-border-radius));
}

.connectors-trust-icon {
    flex-shrink: 0;
    width: 18px;
    height: 18px;
    margin-top: 1px;
    color: var(--md-warning, #b7791f);
}

.connectors-trust-body {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
}

.connectors-trust-title {
    color: var(--md-on-surface);
    font-size: 14px;
    font-weight: 500;
    line-height: 20px;
}

.connectors-trust-check {
    margin-top: 4px;
}

.connectors-form-footer {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
}

/* At narrow widths the state and Test move under the name instead of squeezing it. */
@media (max-width: 420px) {
    .connectors-page :deep(.dashboard-list-row:has(.connectors-row-actions)) {
        flex-wrap: wrap;
    }

    .connectors-page :deep(.dashboard-list-row:has(.connectors-row-actions) .dashboard-list-text) {
        flex-basis: calc(100% - 56px);
    }

    .connectors-row-actions {
        justify-content: flex-start;
        margin-inline-start: 56px;
    }

    .connectors-auth :deep([data-slot='fieldset']) {
        grid-template-columns: 1fr;
    }
}
</style>
