<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useId, watch } from 'vue';
import DashboardListRow from '~/components/dashboard/DashboardListRow.vue';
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

const view = ref<'list' | 'add'>('list');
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

// A disconnected connector keeps its badge after a check, so the row says how the check went.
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

// Add a custom connector: save, test, then choose what people can use.
const draft = ref({ name: '', url: '', key: '', clientId: '', issuer: '' });
const addedId = ref<string | null>(null);
const addStatus = ref<ConnectorTestStatus | null>(null);
const addMessage = ref('');
const addBusy = ref(false);
const added = computed(() => connectors.value.find(item => item.id === addedId.value));
const canTest = computed(() => draft.value.name.trim() && draft.value.url.trim() && !addBusy.value);
const testLabel = computed(() => draft.value.name.trim() ? `${cloudMode.value ? 'Add' : 'Test'} ${draft.value.name.trim()}` : undefined);
// A check applies only to the fields it was started with: editing or leaving the form discards it.
let addSession = 0;
let draftEdits = 0;
// After a passing check clears the key field, retests reuse this tab's key until the field is edited.
// The whole label row is the touch target, so the painted box keeps its size in modals.
const checkboxUi = { base: 'app-modal-row-target', wrapper: 'flex-1', label: 'block py-1.5', description: 'line-clamp-3' };
let keyEdited = false;
let keyVerified = false;

let returnToPreset = false;
async function openAdd(preset = false) {
    returnToPreset = preset;
    addSession++;
    draft.value = { name: preset ? microsoftLearn.name : '', url: preset ? microsoftLearn.url : '', key: '', clientId: '', issuer: '' };
    addedId.value = null;
    addStatus.value = null;
    addMessage.value = '';
    addBusy.value = false;
    keyEdited = false;
    keyVerified = false;
    view.value = 'add';
    await nextTick();
    document.getElementById(`${formId}-name`)?.focus();
}

async function closeAdd() {
    addSession++;
    view.value = 'list';
    await nextTick();
    document.getElementById(returnToPreset && offerPreset.value ? formId + '-preset' : addRowId)?.focus();
}

watch(cloudMode, () => {
    if (view.value === 'add') void closeAdd();
});

function editDraft() {
    draftEdits++;
    addStatus.value = null;
    addMessage.value = '';
}

function editKey() {
    keyEdited = true;
    editDraft();
}

async function testDraft() {
    if (!canTest.value) return;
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
    addStatus.value = null;
    const name = draft.value.name.trim();
    // An untouched empty field reuses the verified key; a cleared field tests without one.
    const key = draft.value.key.trim() || keyEdited ? draft.value.key : undefined;
    try {
        const url = draft.value.url;
        // Retesting after an edit updates the connector this form already created.
        const settings = { name: draft.value.name, url, key };
        const id = added.value
            ? await connectorsApi.saveConnector({ ...settings, id: added.value.id, revision: added.value.revision })
            : connectorsApi.saveConnector(settings);
        if (session !== addSession) return;
        addedId.value = id;
        const status = await connectorsApi.testConnector(id, { key, revision: added.value?.revision });
        if (!current()) return;
        const triedKey = key === undefined ? keyVerified : Boolean(key.trim());
        addStatus.value = status;
        addMessage.value = connectorCheckMessage(status, name, triedKey);
        keyVerified = status === 'ready' && triedKey;
        // A deliberately cleared key stays cleared until a keyed check succeeds.
        if (keyVerified) keyEdited = false;
        if (status === 'ready') draft.value.key = '';
    } catch (caught) {
        if (current()) addMessage.value = connectorErrorMessage(caught, `Couldn’t test ${name}. Try again.`);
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
            <section v-if="connectors.length" class="dashboard-list-group" aria-label="Your connectors">
                <div
                    v-for="connector in displayConnectors"
                    :key="connector.id"
                    class="dashboard-list"
                    role="group"
                    :aria-label="connector.name"
                >
                    <DashboardListRow
                        static
                        icon="i-lucide-plug"
                        :label="connector.name"
                        :description="connector.account ? 'Signed in as ' + connector.account : undefined"
                    >
                        <time v-if="connector.lastUsedAt" class="dashboard-list-description"
                            :datetime="new Date(connector.lastUsedAt).toISOString()"
                            :title="new Date(connector.lastUsedAt).toLocaleString()">{{ connectorLastUsed(connector.lastUsedAt) }}</time>
                        <span v-else class="dashboard-list-description">Not used yet</span>
                        <template #trailing>
                            <span class="connectors-row-actions">
                                <span role="status">
                                    <UBadge :color="connectorStatusBadge[connector.status].color" variant="soft">
                                        {{ connectorStatusBadge[connector.status].label }}
                                    </UBadge>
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
                    <div class="dashboard-list-body">
                        <p v-if="hint(connector)" class="connectors-hint">{{ hint(connector) }}</p>
                        <p role="status" class="connectors-hint" :class="{ 'sr-only': !rowNote(connector) }">
                            {{ rowNote(connector) }}
                        </p>
                        <ConnectorKeyForm
                            v-if="!connector.disconnectPending && (connector.status === 'needs-key' || connector.status === 'disconnected'
                                || connector.status === 'sign-in-expired')"
                            :connector="connector"
                        />
                        <fieldset
                            v-if="canManage && connector.compatibility === 'compatible' && connector.actions.length"
                            class="connectors-choices"
                        >
                            <legend class="connectors-legend">What people can use in chat</legend>
                            <UCheckbox
                                v-for="action in connector.actions"
                                :key="action.name"
                                :model-value="connector.selectedActions.includes(action.name)"
                                v-bind="connectorActionCopy(connector, action)"
                                :ui="checkboxUi"
                                @update:model-value="(on: boolean | 'indeterminate') => toggleAction(connector, action.name, on === true)"
                            />
                        </fieldset>
                        <p v-if="rowErrors[connector.id]" class="text-xs text-[var(--md-error)]" role="alert">
                            {{ rowErrors[connector.id] }}
                        </p>
                        <div class="connectors-manage">
                            <template v-if="confirmingRemove === connector.id">
                                <span class="connectors-hint">Remove {{ connector.name }} from this device?</span>
                                <UButton size="sm" color="error" variant="soft" :label="`Remove ${connector.name}`" @click="remove(connector)" />
                                <UButton size="sm" color="neutral" variant="ghost" label="Cancel" @click="confirmingRemove = null" />
                            </template>
                            <template v-else>
                                <UButton
                                    v-if="connector.disconnectPending || (connector.cloud ? !!connector.grant : connector.status !== 'disconnected')"
                                    size="sm"
                                    color="neutral"
                                    variant="ghost"
                                    :label="connector.disconnectPending ? `Retry disconnecting ${connector.name}` : `Disconnect ${connector.name}`"
                                    @click="disconnect(connector)"
                                />
                                <UButton
                                    size="sm"
                                    color="error"
                                    variant="ghost"
                                    v-if="!connector.cloud"
                                    label="Remove"
                                    :aria-label="`Remove ${connector.name}`"
                                    @click="confirmingRemove = connector.id"
                                />
                            </template>
                        </div>
                    </div>
                </div>
            </section>

            <section v-if="offerPreset" class="dashboard-list-group" aria-label="Suggested connector">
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

        <template v-else>
            <UButton color="neutral" variant="link" class="self-start" :icon="backIcon" label="Connectors" @click="closeAdd" />
            <section class="dashboard-list-group" aria-labelledby="connectors-add-heading">
                <h3 id="connectors-add-heading" class="dashboard-list-heading">Add a custom connector</h3>
                <form class="dashboard-list" novalidate @submit.prevent="testDraft">
                    <div class="dashboard-list-body">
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
                                @update:model-value="editDraft"
                            />
                        </div>
                        <template v-if="cloudMode">
                            <div class="connectors-field">
                                <label :for="`${formId}-client`" class="connectors-label">Sign-in client ID <span class="font-normal opacity-70">(optional)</span></label>
                                <UInput :id="`${formId}-client`" v-model="draft.clientId" autocomplete="off" spellcheck="false" />
                            </div>
                            <div v-if="draft.clientId.trim()" class="connectors-field">
                                <label :for="`${formId}-issuer`" class="connectors-label">Sign-in web address <span class="font-normal opacity-70">(if different)</span></label>
                                <UInput :id="`${formId}-issuer`" v-model="draft.issuer" type="url" autocomplete="off" spellcheck="false" />
                            </div>
                        </template>
                        <div v-else class="connectors-field">
                            <label :for="`${formId}-key`" class="connectors-label">Key <span class="font-normal opacity-70">(optional)</span></label>
                            <UInput
                                :id="`${formId}-key`"
                                v-model="draft.key"
                                type="password"
                                autocomplete="off"
                                spellcheck="false"
                                :aria-describedby="`${formId}-key-note`"
                                @update:model-value="editKey"
                            />
                            <p :id="`${formId}-key-note`" class="connectors-hint">
                                Kept only while this tab is open. After a reload, you’ll enter it again.
                            </p>
                        </div>
                        <div class="flex flex-wrap items-center gap-3">
                            <UButton type="submit" :label="cloudMode ? 'Add' : 'Test'" :aria-label="testLabel" :loading="addBusy" :disabled="!canTest" />
                            <p v-if="addStatus === 'ready'" role="status" class="connectors-hint">
                                <UBadge color="success" variant="soft">Ready</UBadge>
                            </p>
                        </div>
                        <p v-if="addMessage" role="alert" class="text-xs text-[var(--md-error)]">{{ addMessage }}</p>
                    </div>
                </form>
            </section>

            <section
                v-if="addStatus === 'ready' && added?.actions.length"
                class="dashboard-list-group"
                aria-labelledby="connectors-choose-heading"
            >
                <h3 id="connectors-choose-heading" class="dashboard-list-heading">What people can use in chat</h3>
                <div class="dashboard-list">
                    <div class="dashboard-list-body">
                        <UCheckbox
                            v-for="action in added.actions"
                            :key="action.name"
                            :model-value="added.selectedActions.includes(action.name)"
                            v-bind="connectorActionCopy(added, action)"
                            :ui="checkboxUi"
                            @update:model-value="(on: boolean | 'indeterminate') => toggleAction(added!, action.name, on === true)"
                        />
                        <p v-if="rowErrors[added.id]" class="text-xs text-[var(--md-error)]" role="alert">{{ rowErrors[added.id] }}</p>
                        <UButton class="self-start" :label="`Done with ${added.name}`" @click="closeAdd" />
                    </div>
                </div>
            </section>
        </template>
    </div>
</template>

<style scoped>
.connectors-row-actions {
    display: flex;
    flex-wrap: wrap;
    max-width: 100%;
    align-items: center;
    gap: 8px;
}

.connectors-row-actions :deep([data-slot="base"]) {
    white-space: normal;
}

.connectors-hint {
    color: var(--md-on-surface-variant, var(--md-on-surface));
    font-size: 12px;
    line-height: 18px;
}

.connectors-choices {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
}

.connectors-legend,
.connectors-label {
    margin-bottom: 6px;
    color: var(--md-on-surface);
    font-size: 13px;
    font-weight: 500;
}

.connectors-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

.connectors-field .connectors-label {
    margin-bottom: 0;
}

.connectors-manage {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 8px;
    margin-inline: -10px;
}

.connectors-manage .connectors-hint {
    padding-inline: 10px;
    flex-basis: 100%;
}

/* At 320px the badge and Test stack under the name instead of squeezing it. */
@media (max-width: 420px) {
    .connectors-page :deep(.dashboard-list-row:has(.connectors-row-actions)) {
        flex-wrap: wrap;
    }

    .connectors-page :deep(.dashboard-list-row:has(.connectors-row-actions) .dashboard-list-text) {
        flex-basis: calc(100% - 56px);
    }

    .connectors-row-actions {
        margin-inline-start: 52px;
    }
}
</style>
