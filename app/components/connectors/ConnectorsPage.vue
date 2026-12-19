<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, useId, watch, reactive } from 'vue';
import { useElementSize } from '@vueuse/core';
import DashboardListRow from '~/components/dashboard/DashboardListRow.vue';
import ConnectorDefaultSetting from '~/components/dashboard/ConnectorDefaultSetting.vue';
import SidebarEmptyState from '~/components/sidebar/SidebarEmptyState.vue';
import { DASHBOARD_SUBPAGE_KEY } from '~/core/dashboard/dashboard-navigation-types';
import { useConnectors, type ConnectorTestStatus } from '~/composables/connectors/useConnectors';
import { ensureDeferredBootGroup } from '~/utils/deferred-boot';
import { cloudConnectorUnavailableReasons, connectorPermissionSchema, type CloudConnectorInput, type CloudConnectorRegistration, type ConnectorPermission } from '~~/shared/chat/cloud-connectors';
import { addCloudConnectorRegistration, cloudCalendarOwner, ensureCloudConnectorsLoaded } from '~/utils/connectors/cloud-client';
import { containsConnectorKey } from '~/utils/connectors/credential-echo';
import { useIcon } from '~/composables/useIcon';
import ConnectorKeyForm from './ConnectorKeyForm.vue';
import { connectorCheckMessage, connectorErrorMessage, connectorLastUsed, connectorStatusBadge, savedSignInsFirst } from './connector-status';
import { connectorActionChip, connectorActionCopy, isMicrosoftLearn, microsoftLearn } from '~/utils/connectors/preset';
import { useConnectorIntent } from '~/composables/connectors/useConnectorIntent';
import { useSessionContext } from '~/composables/auth/useSessionContext';
import type { ShopConnectorSettings } from '~~/shared/shop/listings';
const icons = reactive({
    bookOpen: useIcon('ui.book'),
    calendar: useIcon('ui.calendar'),
    clock: useIcon('ui.clock'),
    code: useIcon('connectors.code'),
    ellipsis: useIcon('ui.more'),
    fileText: useIcon('connectors.file'),
    keyRound: useIcon('connectors.key'),
    loaderCircle: useIcon('ui.loading'),
    pencil: useIcon('ui.edit'),
    play: useIcon('connectors.test'),
    plus: useIcon('ui.plus'),
    search: useIcon('ui.search'),
    send: useIcon('connectors.send'),
    settings2: useIcon('ui.settings'),
    sparkles: useIcon('ui.sparkles'),
    trash2: useIcon('ui.trash'),
    unplug: useIcon('connectors.disconnect'),
});

type Connector = ReturnType<typeof useConnectors>['connectors']['value'][number];

const connectorsApi = useConnectors();
const { supported, ready, error, connectors, cloudMode, cloudPlanRequired, canManage } = connectorsApi;
const connectorIcon = useIcon('connectors.connector');
const displayConnectors = computed(() => savedSignInsFirst<Connector>(connectors.value));
const offerPreset = computed(() => canManage.value && !cloudMode.value && !connectors.value.some(isMicrosoftLearn));
onMounted(() => {
    void ensureDeferredBootGroup('tools').then(() => {
        if (cloudMode.value) void ensureCloudConnectorsLoaded();
    });
});
const backIcon = useIcon('ui.chevron.left');
const chevronUpIcon = useIcon('ui.chevron.up');
const chevronDownIcon = useIcon('ui.chevron.down');
const shieldIcon = useIcon('ui.shield');
const formId = useId();
const addRowId = `${formId}-add`;
const cardId = (id: string) => `${formId}-connector-${id}`;
const tileId = (id: string) => `${formId}-tile-${id}`;

// The dashboard shell owns the title and back link while a form or a connector's settings are open.
const subpage = inject(DASHBOARD_SUBPAGE_KEY, null);
const closeDashboard = inject<() => void>('or3:dashboard:close', () => {});
const view = ref<'list' | 'add' | 'configure'>('list');
const configuringId = ref<string | null>(null);
const configuring = computed(() => connectors.value.find(item => item.id === configuringId.value));
const addTitle = ref('Add a custom connector');
watch([view, () => configuring.value?.name, addTitle], ([current, name]) => {
    if (!subpage) return;
    subpage.value = current === 'add' ? { title: addTitle.value, back: () => void cancelAdd() }
        : current === 'configure' && name ? { title: name, back: () => void closeConfigure() } : null;
});
// A removed connector has no settings page to stay on.
watch(configuring, current => {
    if (view.value === 'configure' && !current) view.value = 'list';
});
onBeforeUnmount(() => {
    addSession++;
    if (subpage) subpage.value = null;
});

async function openConfigure(id: string, focusSignIn = false) {
    configuringId.value = id;
    confirmingRemove.value = null;
    editDetails.value = null;
    replacingKey.value = false;
    view.value = 'configure';
    await nextTick();
    const card = document.getElementById(cardId(id));
    const signIn = focusSignIn ? card?.querySelector<HTMLButtonElement>('form button[type="submit"]') : null;
    (signIn ?? card)?.focus();
}

async function closeConfigure() {
    const id = configuringId.value;
    confirmingRemove.value = null;
    editDetails.value = null;
    replacingKey.value = false;
    view.value = 'list';
    await nextTick();
    if (id) document.getElementById(tileId(id))?.focus();
}

const rowErrors = ref<Record<string, string>>({});
const rowNotes = ref<Record<string, string>>({});
const confirmingRemove = ref<string | null>(null);
const editDetails = ref<{ name: string; url: string; revision: string; busy: boolean; error: string } | null>(null);
const replacingKey = ref(false);

async function openDetails(connector: Connector) {
    replacingKey.value = false;
    editDetails.value = { name: connector.name, url: connector.url, revision: connector.revision, busy: false, error: '' };
    await nextTick();
    document.getElementById(`${formId}-edit-name`)?.focus();
}

async function closeDetails() {
    editDetails.value = null;
    await nextTick();
    document.getElementById(`${formId}-edit-details`)?.focus();
}

async function saveDetails(connector: Connector) {
    const draft = editDetails.value;
    if (!draft || draft.busy || !draft.name.trim() || !draft.url.trim()) return;
    const { id } = connector;
    const { name, url, revision } = draft;
    draft.busy = true;
    draft.error = '';
    try {
        if (connector.cloud) await connectorsApi.renameCloudConnector(id, name, revision);
        else await connectorsApi.saveConnector({ id, name, url, revision });
        if (editDetails.value === draft) {
            if (url !== connector.url) failedLogos.value.delete(id);
            await closeDetails();
        }
    } catch (caught) {
        draft.error = connectorErrorMessage(caught, 'Couldn’t save these changes. Try again.');
    } finally {
        draft.busy = false;
    }
}

async function setReplacingKey(open: boolean) {
    replacingKey.value = open;
    await nextTick();
    if (open) document.getElementById(`${formId}-new-key`)?.querySelector('input')?.focus();
    else (document.getElementById(`${formId}-replace-key`) ??
        (configuringId.value ? document.getElementById(cardId(configuringId.value)) : null))?.focus();
}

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

const permissionChoices: { value: ConnectorPermission; label: string }[] = [
    { value: 'ask', label: 'Ask first' },
    { value: 'auto', label: 'Runs automatically' },
    { value: 'off', label: 'Disabled' },
];
const restrictedPermissionChoices = permissionChoices.map(item => ({ ...item, disabled: item.value === 'auto' }));

function changePermission(connector: Connector, name: string, value: unknown) {
    const choice = connectorPermissionSchema.safeParse(value);
    if (!choice.success) return;
    return run(connector.id, () => connectorsApi.setActionPermission(connector.id, name, choice.data, connector.revision),
        'Couldn’t save this choice. Try again.');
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
    if (connector.retired) return 'Removed from the workspace. Disconnect to clear your saved sign-in.';
    if (connector.status === 'incompatible' || connector.status === 'temporary-failure')
        return connectorCheckMessage(connector.status, connector.name, false);
    return '';
}

function showKeyForm(connector: Connector) {
    return !connector.retired && !connector.disconnectPending && (connector.status === 'needs-key' || connector.status === 'disconnected'
        || connector.status === 'sign-in-expired');
}

function canReplaceKey(connector: Connector) {
    if (connector.cloud) return !connector.anonymous && !!connector.grant && !connector.accountId
        && !connector.disconnectPending && connector.status !== 'sign-in-expired' && connector.status !== 'vault-unavailable';
    return connector.requiresKey && !connector.missingKey;
}

function canDisconnect(connector: Connector) {
    return connector.disconnectPending || (connector.cloud ? !!connector.grant : connector.status !== 'disconnected');
}

function canRemove(connector: Connector) {
    return !connector.cloud || (canManage.value && !connector.retired);
}

function showFooter(connector: Connector) {
    return canDisconnect(connector) || canRemove(connector);
}

function personalApprovalText(action: object) {
    const hosts = 'personalUploadHosts' in action ? action.personalUploadHosts as string[] | undefined : undefined;
    return hosts?.length ? `Sends chat files to ${hosts.join(', ')} without asking` : 'You allowed this to run automatically';
}

function showActions(connector: Connector) {
    return !connector.retired && canManage.value && connector.compatibility === 'compatible' && connector.actions.length > 0;
}

/** Initials stand in for a logo: "Team Notes" → "TN", "Calendar" → "CA". */
function monogram(name: string) {
    const words = name.trim().split(/\s+/).filter(Boolean);
    const [first = '?', second] = words;
    const letters = second ? [Array.from(first)[0], Array.from(second)[0]] : Array.from(first).slice(0, 2);
    return letters.join('').toLocaleUpperCase();
}

// The browser already talks to a static connector's address, so its own icon can stand in for a logo.
// Cloud connectors run on the server; the browser never contacts them, so they keep initials.
const failedLogos = ref(new Set<string>());
function logoUrl(connector: Connector) {
    if (connector.cloud || failedLogos.value.has(connector.id)) return undefined;
    try { return new URL('/favicon.ico', connector.url).href; } catch { return undefined; }
}
function logoFailed(id: string) {
    failedLogos.value = new Set(failedLogos.value).add(id);
}

// Narrow panels fold Disconnect into the menu so the card keeps one row of actions.
const page = ref<HTMLElement | null>(null);
const { width: pageWidth } = useElementSize(page);
const narrow = computed(() => pageWidth.value > 0 && pageWidth.value < 560);

/** Short labels for what this connector can do in chat right now. */
function enabledActions(connector: Connector) {
    if (connector.retired) return [];
    return connector.actions.filter(action => connector.selectedActions.includes(action.name))
        .map(action => connectorActionChip(connector, action));
}

function actionIcon(label: string) {
    const text = label.toLowerCase();
    if (/send|invit|message|post/.test(text)) return icons.send;
    if (/time|calendar|schedul/.test(text)) return icons.calendar;
    if (/code/.test(text)) return icons.code;
    if (/search|find|look/.test(text)) return icons.search;
    if (/read|page|document|file|note/.test(text)) return icons.fileText;
    return icons.sparkles;
}

function canTest(connector: Connector) {
    return !connector.testing && !(connector.cloud && ((!connector.grant && connector.status !== 'vault-unavailable')
        || connector.disconnectPending || connector.status === 'sign-in-expired'));
}

type MenuItem = { label: string; icon: string; color?: 'error'; disabled?: boolean; onSelect: () => void };

/** The card keeps Configure in view; checking, disconnecting and removing live in its menu. */
function moreItems(connector: Connector) {
    const everyday: MenuItem[] = [];
    if (!connector.retired && (canTest(connector) || connector.testing)) everyday.push({ label: connector.testing ? 'Checking…' : 'Test',
        icon: icons.play, disabled: connector.testing, onSelect: () => void test(connector) });
    if (canDisconnect(connector)) everyday.push({ label: connector.disconnectPending ? 'Retry disconnecting' : 'Disconnect',
        icon: icons.unplug, onSelect: () => void disconnect(connector) });
    // A Cloud connector nobody has signed in to yet still gets a menu, so every card looks and works the same.
    else if (connector.cloud && !connector.retired && !connector.grant)
        everyday.push({ label: connector.anonymous ? 'Connect' : 'Sign in', icon: icons.keyRound,
            onSelect: () => void openConfigure(connector.id, true) });
    const removal: MenuItem[] = canRemove(connector)
        ? [{ label: 'Remove', icon: icons.trash2, color: 'error', onSelect: () => { confirmingRemove.value = connector.id; } }]
        : [];
    return [everyday, removal].filter(group => group.length);
}

// Add a custom connector: describe it, confirm trust, then connect (save and check) in one step.
type SignIn = 'none' | 'key' | 'members';
const draft = ref({ name: '', url: '', auth: 'none' as SignIn, key: '', clientId: '', issuer: '', trusted: false });
/** Plain choices a non-technical person can read at a glance. */
const signInOptions = computed(() => cloudMode.value
    ? [
        { value: 'members' as const, label: 'Each person signs in', description: 'People connect their own account before using it.' },
        { value: 'none' as const, label: 'No sign-in needed', description: 'People can use it after the connection is checked.' },
    ]
    : [
        { value: 'none' as const, label: 'No key needed', description: 'The service is open to anyone with its address.' },
        { value: 'key' as const, label: 'Use a key', description: 'Paste the key the service gave you.' },
    ]);
const showSignInSettings = ref(false);
const addedId = ref<string | null>(null);
let addedCloudSettings: CloudConnectorRegistration | undefined;
let cloudAddRequestId: string | undefined;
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
async function openAdd(preset?: { name: string; url: string } & Partial<ShopConnectorSettings>, title = 'Add a custom connector') {
    returnToPreset = preset === microsoftLearn;
    addTitle.value = title;
    addSession++;
    const signIn = preset ? preset.signIn === 'members' : cloudMode.value;
    draft.value = { name: preset?.name ?? '', url: preset?.url ?? '',
        auth: signIn ? cloudMode.value ? 'members' : 'key' : 'none', key: '',
        clientId: preset?.clientId ?? '', issuer: preset?.issuer ?? '', trusted: false };
    showSignInSettings.value = false;
    addedId.value = null;
    addedCloudSettings = undefined;
    cloudAddRequestId = cloudMode.value ? crypto.randomUUID() : undefined;
    addMessage.value = '';
    addBusy.value = false;
    keyEdited = false;
    keyVerified = false;
    view.value = 'add';
    await nextTick();
    document.getElementById(`${formId}-${preset ? 'trust' : 'name'}`)?.focus();
}

const intent = useConnectorIntent();
const session = useSessionContext();
onBeforeUnmount(() => { intent.value = null; });
watch([intent, ready, connectors], ([next]) => {
    if (!next || !ready.value || error.value || cloudPlanRequired.value) return;
    intent.value = null;
    if (next.workspaceId !== session.data.value?.session?.workspace?.id) return;
    const saved = connectors.value.find(item => !item.retired && ('openId' in next ? item.id === next.openId : item.url === next.add.url));
    if (saved) void openConfigure(saved.id);
    else if ('add' in next && supported.value && canManage.value) void openAdd(next.add, `Connect ${next.add.name}`);
}, { immediate: true });

async function closeAdd(focusId?: string) {
    addSession++;
    draft.value.key = '';
    view.value = 'list';
    await nextTick();
    document.getElementById(focusId ?? (returnToPreset && offerPreset.value ? formId + '-preset' : addRowId))?.focus();
}

/** A connector that failed its check stays listed with its state, so it can be retried or removed. */
function cancelAdd() {
    return closeAdd(added.value ? tileId(added.value.id) : undefined);
}

watch([cloudMode, cloudCalendarOwner], () => {
    if (view.value !== 'list') void closeAdd();
}, { flush: 'sync' });

function editDraft() {
    draftEdits++;
    addMessage.value = '';
}

function editKey() {
    keyEdited = true;
    editDraft();
}

const parseDraftUrl = (url: string) => URL.canParse(url) ? new URL(url) : null;
watch(() => draft.value.url, (url, previous) => {
    if (!cloudMode.value || parseDraftUrl(url)?.origin === parseDraftUrl(previous)?.origin) return;
    draft.value.key = '';
    draft.value.trusted = false;
}, { flush: 'sync' });

function sameCloudDestination(registered: CloudConnectorRegistration, input: CloudConnectorInput) {
    return registered.url === parseDraftUrl(input.url)?.href && registered.signIn === input.signIn &&
        registered.clientId === input.clientId && registered.issuer === input.issuer;
}

async function submitCloudDraft(current: () => boolean) {
    const memberSignIn = draft.value.auth === 'members';
    const key = memberSignIn ? draft.value.key.trim() : '';
    const settings: CloudConnectorInput = {
        name: draft.value.name.trim(),
        url: draft.value.url.trim(),
        signIn: memberSignIn ? 'members' : 'none',
        clientId: memberSignIn ? draft.value.clientId.trim() || undefined : undefined,
        issuer: memberSignIn && draft.value.clientId.trim() ? draft.value.issuer.trim() || undefined : undefined,
    };
    // Check form details before they enter the workspace catalog.
    if (containsConnectorKey(Object.values(settings), key)) throw new Error('Enter the key separately.');

    let registration = addedCloudSettings;
    if (!registration || !sameCloudDestination(registration, settings)) {
        const replaces = registration && { id: registration.id, revision: registration.revision };
        registration = await addCloudConnectorRegistration({ ...settings, requestId: cloudAddRequestId, replaces });
        if (!current()) return;
        addedId.value = registration.id;
        addedCloudSettings = registration;
        // An earlier submission may have committed before its response was lost.
        if (!sameCloudDestination(registration, settings) || registration.name !== settings.name)
            throw new Error('The previous Add finished. Select Add again to apply your changes.');
    } else if (registration.name !== settings.name) {
        try {
            await connectorsApi.renameCloudConnector(registration.id, settings.name, registration.revision);
        } catch (failure) {
            if (!current()) return;
            // The mutation reloads the catalog even when the rename response is lost.
            const refreshed = added.value;
            if (error.value || !refreshed?.cloud || refreshed.retired) throw failure;
            addedCloudSettings = { ...registration, name: refreshed.name, revision: refreshed.revision };
            if (refreshed.name !== settings.name) throw failure;
        }
        if (!current()) return;
        addedCloudSettings = { ...registration, name: settings.name, revision: added.value?.revision ?? registration.revision };
    }
    const { id } = registration;

    // An empty key hands off to account sign-in, or retries discovery if the key was already saved.
    const connector = added.value;
    const needsSignIn = memberSignIn && !key && !(connector?.cloud && connector.grant);
    if (!needsSignIn) {
        const replacement = key && connector?.cloud && connector.grant && canReplaceKey(connector)
            ? { revision: connector.revision, grant: connector.grant } : undefined;
        const status = key
            ? await connectorsApi.reconnect(id, { key, replacement })
            : await connectorsApi.testConnector(id);
        if (!current()) return;
        if (key && added.value?.cloud && added.value.grant) draft.value.key = '';
        if (status !== 'ready') {
            addMessage.value = connectorCheckMessage(status, settings.name, Boolean(key)) ||
                `Couldn’t test ${settings.name}. Try again.`;
            return;
        }
    }
    if (!added.value) throw new Error(`Couldn’t load ${settings.name}. Try again.`);
    await openConfigure(id, needsSignIn && added.value.signIn);
}

async function submitDraft() {
    if (!canSubmit.value) return;
    const session = addSession;
    const edits = draftEdits;
    const current = () => session === addSession && edits === draftEdits;
    addBusy.value = true;
    addMessage.value = '';
    const name = draft.value.name.trim();
    // "No key needed" checks anonymously; an untouched empty key field reuses the verified key.
    const key = draft.value.auth === 'none' ? '' : draft.value.key.trim() || keyEdited ? draft.value.key : undefined;
    try {
        if (cloudMode.value) {
            await submitCloudDraft(current);
            return;
        }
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
            // Land on its settings: reads are already on, and anything that changes data is off.
            draft.value.key = '';
            addSession++;
            await openConfigure(id);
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
    <div ref="page" class="dashboard-page-frame connectors-page text-sm" :class="{ 'min-h-full': cloudPlanRequired }">
        <p v-if="!ready" class="or3-loading-delay supporting-text opacity-70" role="status">Loading connectors…</p>
        <p v-else-if="!supported" class="supporting-text">Connectors aren’t available on this site yet.</p>

        <SidebarEmptyState
            v-else-if="cloudPlanRequired"
            class="flex-1 !h-auto"
            :icon="connectorIcon"
            title="Cloud access required"
            description="Use MCP tools in your chats with OR3 Cloud."
        >
            <template #actions>
                <UButton color="neutral" variant="solid" to="/billing" label="View Cloud plan" @click="closeDashboard" />
            </template>
        </SidebarEmptyState>

        <template v-else-if="view === 'configure' && configuring">
            <div
                v-for="connector in [configuring!]"
                :id="cardId(connector.id)"
                :key="connector.id"
                class="connectors-detail"
                role="group"
                :aria-label="connector.name"
                tabindex="-1"
            >
                <div class="dashboard-list">
                    <div class="dashboard-list-row connectors-status-row">
                        <span class="connectors-logo" aria-hidden="true">
                            <img v-if="logoUrl(connector)" :src="logoUrl(connector)" alt="" referrerpolicy="no-referrer" @error="logoFailed(connector.id)">
                            <template v-else>{{ monogram(connector.name) }}</template>
                        </span>
                        <span class="dashboard-list-text">
                            <span role="status" class="self-start">
                                <UBadge size="md" variant="soft" :color="connectorStatusBadge[connector.status].color">
                                    {{ connectorStatusBadge[connector.status].label }}
                                </UBadge>
                            </span>
                            <span class="connectors-tile-meta">
                                <span v-if="connector.account">Signed in as {{ connector.account }}</span>
                                <time
                                    v-if="connector.lastUsedAt"
                                    :datetime="new Date(connector.lastUsedAt).toISOString()"
                                    :title="new Date(connector.lastUsedAt).toLocaleString()"
                                >{{ connectorLastUsed(connector.lastUsedAt) }}</time>
                                <span v-else>Not used yet</span>
                            </span>
                        </span>
                        <UButton
                            v-if="!connector.retired && (canTest(connector) || connector.testing)"
                            size="sm"
                            color="neutral"
                            variant="outline"
                            :icon="icons.play"
                            label="Test"
                            :aria-label="`Test ${connector.name}`"
                            :loading="connector.testing"
                            @click="test(connector)"
                        />
                    </div>
                    <div v-if="hint(connector) || rowNote(connector) || (!replacingKey && showKeyForm(connector))" class="connectors-card-section">
                        <p v-if="hint(connector)" class="connectors-hint">{{ hint(connector) }}</p>
                        <p v-if="rowNote(connector)" role="status" class="connectors-hint">{{ rowNote(connector) }}</p>
                        <ConnectorKeyForm v-if="!replacingKey && showKeyForm(connector)" :connector="connector" />
                    </div>
                </div>

                <div v-if="!connector.retired && (canManage || canReplaceKey(connector))" class="dashboard-list">
                    <DashboardListRow
                        v-if="canManage && !editDetails && !replacingKey"
                        :id="`${formId}-edit-details`"
                        :icon="icons.pencil"
                        label="Edit details"
                        aria-label="Edit details"
                        :description="connector.cloud ? 'Change the name' : 'Change the name or web address'"
                        @click="openDetails(connector)"
                    />
                    <form v-else-if="editDetails" class="connectors-card-section" @submit.prevent="saveDetails(connector)">
                        <div class="connectors-field">
                            <label :for="`${formId}-edit-name`" class="connectors-label">Name</label>
                            <UInput :id="`${formId}-edit-name`" v-model="editDetails.name" :maxlength="120"
                                autocomplete="off" required :disabled="editDetails.busy" />
                        </div>
                        <div class="connectors-field">
                            <label :for="`${formId}-edit-url`" class="connectors-label">Web address</label>
                            <UInput :id="`${formId}-edit-url`" v-model="editDetails.url" type="url"
                                autocomplete="off" spellcheck="false" required :readonly="!!connector.cloud"
                                :disabled="editDetails.busy" :aria-describedby="`${formId}-edit-url-note`" />
                            <p :id="`${formId}-edit-url-note`" class="connectors-hint">
                                {{ connector.cloud ? 'To change the address, remove this connector and add it again.'
                                    : connector.requiresKey ? 'Changing the address clears the saved key and turns this connector off in every chat.'
                                    : 'Changing the address turns this connector off in every chat.' }}
                            </p>
                        </div>
                        <p v-if="editDetails.error" class="connectors-hint text-error" role="alert">{{ editDetails.error }}</p>
                        <div class="flex flex-wrap gap-2">
                            <UButton type="submit" size="sm" label="Save changes" :loading="editDetails.busy" />
                            <UButton type="button" size="sm" color="neutral" variant="ghost" label="Cancel"
                                :disabled="editDetails.busy" @click="closeDetails" />
                        </div>
                    </form>
                    <DashboardListRow
                        v-if="!editDetails && !replacingKey && canReplaceKey(connector)"
                        :id="`${formId}-replace-key`"
                        :icon="icons.keyRound"
                        label="Replace key"
                        @click="setReplacingKey(true)"
                    />
                    <div v-if="replacingKey" :id="`${formId}-new-key`" class="connectors-card-section">
                        <ConnectorKeyForm :key="connector.url" :connector="connector" replace
                            @close-replace="setReplacingKey(false)" />
                    </div>
                </div>

                <section v-if="showActions(connector)" class="dashboard-list-group" :aria-labelledby="`${cardId(connector.id)}-actions`">
                    <h3 :id="`${cardId(connector.id)}-actions`" class="dashboard-list-heading">What people can use in chat</h3>
                    <div class="dashboard-list">
                        <div v-for="action in connector.actions" :key="action.name" class="dashboard-list-row connectors-permission-row">
                            <span class="dashboard-list-icon" aria-hidden="true">
                                <UIcon :name="actionIcon(connectorActionCopy(connector, action).label)" class="size-5" />
                            </span>
                            <span class="dashboard-list-text">
                                <span class="dashboard-list-label">{{ connectorActionCopy(connector, action).label }}</span>
                                <span v-if="connectorActionCopy(connector, action).description" class="dashboard-list-description connectors-clamp">
                                    {{ connectorActionCopy(connector, action).description }}
                                </span>
                                <span v-if="action.alwaysAsk || action.readOnly === false"
                                    :id="`${cardId(connector.id)}-permission-${action.name}`" class="dashboard-list-description text-warning">
                                    {{ action.alwaysAsk ? 'Requires approval because this tool may take a high-impact action.'
                                        : 'If set to automatic, this tool can make changes without asking.' }}
                                </span>
                            </span>
                            <USelect :model-value="action.workspaceMode"
                                :items="action.alwaysAsk ? restrictedPermissionChoices : permissionChoices"
                                color="neutral" size="sm" class="shrink-0"
                                :content="{ align: 'end' }"
                                :ui="{ content: 'min-w-[11rem] max-w-[calc(100vw-1rem)]', itemLabel: 'whitespace-normal break-words' }"
                                :aria-label="connectorActionCopy(connector, action).label"
                                :aria-describedby="action.alwaysAsk || action.readOnly === false
                                    ? `${cardId(connector.id)}-permission-${action.name}` : undefined"
                                @update:model-value="changePermission(connector, action.name, $event)"
                            />
                        </div>
                    </div>
                </section>

                <details v-if="connector.cloud && connector.unavailableActions?.length" class="dashboard-list-group">
                    <summary class="dashboard-list-heading">Tools unavailable in OR3 ({{ connector.unavailableActions.length }})</summary>
                    <ul class="dashboard-list">
                        <li v-for="action in connector.unavailableActions" :key="action.name" class="dashboard-list-row">
                            <span class="dashboard-list-text">
                                <span class="dashboard-list-label">{{ action.name }}</span>
                                <span class="dashboard-list-description">{{ cloudConnectorUnavailableReasons[action.reason] }}</span>
                            </span>
                        </li>
                    </ul>
                </details>

                <section v-if="!connector.retired && connector.actions.some(action => action.personalAuto)" class="dashboard-list-group"
                    :aria-labelledby="`${cardId(connector.id)}-personal-actions`">
                    <h3 :id="`${cardId(connector.id)}-personal-actions`" class="dashboard-list-heading">Your automatic approvals</h3>
                    <div class="dashboard-list">
                        <div v-for="action in connector.actions.filter(item => item.personalAuto)" :key="action.name" class="dashboard-list-row">
                            <span class="dashboard-list-text">
                                <span class="dashboard-list-label">{{ connectorActionCopy(connector, action).label }}</span>
                                <span class="dashboard-list-description">{{ personalApprovalText(action) }}</span>
                            </span>
                            <UButton size="sm" variant="outline" color="neutral" label="Undo"
                                :aria-label="`Undo automatic approval for ${connectorActionCopy(connector, action).label}`"
                                @click="run(connector.id, () => connectorsApi.undoAutomaticApproval(connector.id, action.name, connector.revision),
                                    'Couldn’t undo this approval. Try again.')" />
                        </div>
                    </div>
                </section>

                <p v-if="rowErrors[connector.id]" class="dashboard-list-footnote text-error" role="alert">{{ rowErrors[connector.id] }}</p>

                <div v-if="showFooter(connector)" class="dashboard-list">
                    <DashboardListRow
                        v-if="canDisconnect(connector)"
                        :icon="icons.unplug"
                        :label="connector.disconnectPending ? 'Retry disconnecting' : 'Disconnect'"
                        :description="connector.cloud ? 'Signs you out of this service' : 'Stops chats from using it until you reconnect'"
                        :aria-label="connector.disconnectPending ? `Retry disconnecting ${connector.name}` : `Disconnect ${connector.name}`"
                        @click="disconnect(connector)"
                    ><template #trailing><span /></template></DashboardListRow>
                    <div v-if="confirmingRemove === connector.id" class="dashboard-list-row connectors-confirm-row">
                        <span class="dashboard-list-text">
                            <span class="dashboard-list-label">Remove {{ connector.name }}?</span>
                            <span class="dashboard-list-description">{{ connector.cloud ? 'It stops working in every chat in this workspace.' : 'It disappears from this device and from every chat.' }}</span>
                        </span>
                        <UButton size="sm" color="neutral" variant="ghost" label="Cancel" @click="confirmingRemove = null" />
                        <UButton size="sm" color="error" variant="soft" :label="`Remove ${connector.name}`" @click="remove(connector)" />
                    </div>
                    <DashboardListRow
                        v-else-if="canRemove(connector)"
                        danger
                        :icon="icons.trash2"
                        label="Remove"
                        :aria-label="`Remove ${connector.name}`"
                        @click="confirmingRemove = connector.id"
                    ><template #trailing><span /></template></DashboardListRow>
                </div>
            </div>
        </template>

        <template v-else-if="view !== 'add'">
            <p v-if="error" class="dashboard-list-footnote text-error" role="alert">{{ error }}</p>
            <section class="dashboard-list" aria-label="New chat defaults">
                <ConnectorDefaultSetting />
            </section>
            <section v-if="connectors.length" class="connectors-section" aria-label="Your connectors">
                <h3 class="connectors-section-title" aria-hidden="true">
                    Your connectors <span class="connectors-section-count">{{ connectors.length }}</span>
                </h3>
                <div
                    v-for="connector in displayConnectors"
                    :id="tileId(connector.id)"
                    :key="connector.id"
                    class="connectors-tile"
                    role="group"
                    :aria-label="connector.name"
                    tabindex="-1"
                >
                    <span class="connectors-logo" aria-hidden="true">
                        <img v-if="logoUrl(connector)" :src="logoUrl(connector)" alt="" referrerpolicy="no-referrer" @error="logoFailed(connector.id)">
                        <template v-else>{{ monogram(connector.name) }}</template>
                    </span>
                    <div class="connectors-tile-body">
                        <div class="connectors-tile-title">
                            <span class="connectors-tile-name">{{ connector.name }}</span>
                            <span role="status" class="connectors-tile-status">
                                <UBadge size="md" variant="soft" :color="connectorStatusBadge[connector.status].color">
                                    {{ connectorStatusBadge[connector.status].label }}
                                </UBadge>
                                <span v-if="connector.testing" class="or3-loading-delay inline-flex"><UIcon :name="icons.loaderCircle" class="size-4 animate-spin" aria-hidden="true" /></span>
                                <span v-if="connector.testing" class="sr-only">Checking {{ connector.name }}</span>
                            </span>
                        </div>
                        <span v-if="connector.account" class="connectors-tile-account">Signed in as {{ connector.account }}</span>
                        <span class="connectors-tile-meta">
                            <UIcon :name="icons.clock" class="size-3.5 shrink-0" aria-hidden="true" />
                            <time
                                v-if="connector.lastUsedAt"
                                :datetime="new Date(connector.lastUsedAt).toISOString()"
                                :title="new Date(connector.lastUsedAt).toLocaleString()"
                            >{{ connectorLastUsed(connector.lastUsedAt) }}</time>
                            <span v-else>Not used yet</span>
                        </span>
                        <p v-if="hint(connector)" class="connectors-hint">{{ hint(connector) }}</p>
                        <p role="status" class="connectors-hint" :class="{ 'sr-only': !rowNote(connector) }">{{ rowNote(connector) }}</p>
                        <p v-if="rowErrors[connector.id]" class="connectors-tile-error" role="alert">{{ rowErrors[connector.id] }}</p>
                    </div>
                    <div class="connectors-tile-controls">
                        <UButton
                            size="sm"
                            color="neutral"
                            :variant="narrow ? 'ghost' : 'outline'"
                            :icon="icons.settings2"
                            :label="narrow ? undefined : 'Configure'"
                            :square="narrow"
                            :aria-label="`Configure ${connector.name}`"
                            @click="openConfigure(connector.id)"
                        />
                        <UDropdownMenu v-if="moreItems(connector).length" :items="moreItems(connector)" :content="{ align: 'end', sideOffset: 4 }">
                            <UButton
                                size="sm"
                                color="neutral"
                                variant="ghost"
                                :icon="icons.ellipsis"
                                class="connectors-more"
                                :aria-label="`More for ${connector.name}`"
                            />
                        </UDropdownMenu>
                    </div>
                    <div v-if="enabledActions(connector).length || confirmingRemove === connector.id" class="connectors-tile-foot">
                        <ul v-if="enabledActions(connector).length" class="connectors-chips" aria-label="Can use in chat">
                            <li v-for="label in enabledActions(connector).slice(0, 3)" :key="label">
                                <UBadge size="md" color="neutral" variant="soft" :icon="actionIcon(label)" :label="label" class="connectors-chip" />
                            </li>
                            <li v-if="enabledActions(connector).length > 3">
                                <UBadge size="md" color="neutral" variant="outline" :label="`+${enabledActions(connector).length - 3}`" />
                            </li>
                        </ul>
                        <div v-if="confirmingRemove === connector.id" class="connectors-tile-actions connectors-tile-confirm">
                            <span class="connectors-hint">{{ connector.cloud ? 'Remove from this workspace?' : 'Remove from this device?' }}</span>
                            <UButton size="sm" color="neutral" variant="ghost" label="Cancel" @click="confirmingRemove = null" />
                            <UButton size="sm" color="error" variant="soft" :label="`Remove ${connector.name}`" @click="remove(connector)" />
                        </div>
                    </div>
                </div>
            </section>

            <section v-if="offerPreset" class="connectors-section" aria-label="Available">
                <h3 class="connectors-section-title" aria-hidden="true">
                    Available <span class="connectors-section-count">1</span>
                </h3>
                <div class="connectors-offers">
                    <div class="connectors-tile connectors-offer">
                        <span class="connectors-logo" aria-hidden="true"><UIcon :name="icons.bookOpen" class="size-5" /></span>
                        <div class="connectors-tile-body">
                            <span class="connectors-tile-name">{{ microsoftLearn.name }}</span>
                            <span class="connectors-tile-account">{{ microsoftLearn.task }}</span>
                            <ul class="connectors-chips" aria-label="Can use in chat">
                                <li v-for="label in microsoftLearn.capabilities" :key="label">
                                    <UBadge size="md" color="neutral" variant="soft" :icon="actionIcon(label)" :label="label" class="connectors-chip" />
                                </li>
                            </ul>
                        </div>
                        <UButton
                            :id="formId + '-preset'"
                            size="sm"
                            label="Connect"
                            :block="narrow"
                            class="connectors-offer-connect"
                            :aria-label="`Connect ${microsoftLearn.name}: ${microsoftLearn.task}`"
                            @click="openAdd(microsoftLearn)"
                        />
                    </div>
                </div>
            </section>

            <section v-if="canManage" class="connectors-section" aria-labelledby="connectors-advanced-heading">
                <h3 id="connectors-advanced-heading" class="connectors-section-title">Advanced</h3>
                <div class="dashboard-list">
                    <DashboardListRow
                        :id="addRowId"
                        :icon="icons.plus"
                        label="Add a custom connector"
                        description="Connect a service by its web address"
                        @click="openAdd()"
                    />
                </div>
            </section>
        </template>

        <form v-else class="connectors-form" novalidate :aria-label="addTitle" @submit.prevent="submitDraft">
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
                        :disabled="cloudMode && addBusy"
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
                        :disabled="cloudMode && addBusy"
                        @update:model-value="editDraft"
                    />
                    <p :id="`${formId}-url-note`" class="connectors-hint">
                        {{ cloudMode && addedId ? 'Changing the web address or sign-in settings replaces this connector.'
                            : 'The address the service gives you for connecting apps.' }}
                    </p>
                </div>

                <fieldset class="connectors-field" :disabled="cloudMode && addBusy">
                    <legend class="connectors-label connectors-legend">Sign-in</legend>
                    <div class="connectors-choice-list">
                        <div v-for="option in signInOptions" :key="option.value" class="connectors-choice-item">
                            <label class="connectors-choice">
                                <input
                                    v-model="draft.auth"
                                    type="radio"
                                    :name="`${formId}-auth`"
                                    :value="option.value"
                                    class="connectors-choice-radio"
                                    @change="editDraft"
                                >
                                <span class="connectors-choice-text">
                                    <span class="connectors-choice-title">{{ option.label }}</span>
                                    <span class="connectors-choice-description">{{ option.description }}</span>
                                </span>
                            </label>
                            <!-- What the chosen option needs sits inside it, aligned with its text. -->
                            <div v-if="option.value !== 'none' && draft.auth === option.value" class="connectors-choice-detail">
                                <div class="connectors-field">
                                    <label :for="`${formId}-key`" class="connectors-label">
                                        <template v-if="cloudMode">Your key <span class="connectors-label-note">(optional)</span></template>
                                        <template v-else>Key</template>
                                    </label>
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
                                        {{ cloudMode ? 'If you have one. Otherwise, sign in after adding.'
                                            : 'Kept only while this tab is open. After a reload, you’ll enter it again.' }}
                                    </p>
                                </div>
                                <template v-if="cloudMode">
                                    <button
                                        type="button"
                                        class="connectors-disclosure"
                                        :aria-expanded="showSignInSettings"
                                        :aria-controls="`${formId}-sign-in`"
                                        @click="showSignInSettings = !showSignInSettings"
                                    >
                                        Advanced sign-in settings
                                        <UIcon :name="showSignInSettings ? chevronUpIcon : chevronDownIcon" class="size-3.5" aria-hidden="true" />
                                    </button>
                                    <div v-show="showSignInSettings" :id="`${formId}-sign-in`" class="connectors-field">
                                        <label :for="`${formId}-client`" class="connectors-label">Sign-in client ID <span class="connectors-label-note">(optional)</span></label>
                                        <UInput :id="`${formId}-client`" v-model="draft.clientId" autocomplete="off" spellcheck="false" />
                                        <template v-if="draft.clientId.trim()">
                                            <label :for="`${formId}-issuer`" class="connectors-label">Sign-in web address <span class="connectors-label-note">(if different)</span></label>
                                            <UInput :id="`${formId}-issuer`" v-model="draft.issuer" type="url" autocomplete="off" spellcheck="false" />
                                        </template>
                                    </div>
                                </template>
                            </div>
                        </div>
                    </div>
                </fieldset>
            </div>

            <div class="connectors-trust">
                <UIcon :name="shieldIcon" class="connectors-trust-icon" aria-hidden="true" />
                <div class="connectors-trust-body">
                    <p class="connectors-trust-title">Only connect services you trust</p>
                    <p class="connectors-hint">
                        A connected service sees what the assistant sends it, and its replies could try to steer the
                        assistant. Actions can run automatically. Actions like publishing or sending messages ask every time.
                    </p>
                    <UCheckbox
                        :id="`${formId}-trust`"
                        v-model="draft.trusted"
                        label="I trust this service"
                        :disabled="cloudMode && addBusy"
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

.connectors-card-section {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px 18px 14px;
    border-top: var(--md-border-width, 1px) solid var(--md-border-color);
}

/* The surrounding list already draws its edge; a leading section would double it. */
.connectors-card-section:first-child {
    border-top: 0;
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

.connectors-legend {
    margin-bottom: 8px;
}

/* Plain choices: a radio, a short title and one line on what it means. */
.connectors-choice-list {
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border: var(--md-border-width, 1px) solid var(--md-border-color);
    border-radius: var(--md-border-radius, 10px);
}

.connectors-choice {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    padding: 12px 14px;
    cursor: pointer;
    transition: background-color var(--app-motion-duration-fast, 100ms) var(--app-motion-easing-standard, ease);
}

.connectors-choice-item + .connectors-choice-item {
    border-top: var(--md-border-width, 1px) solid var(--md-border-color);
}

.connectors-choice-item:has(.connectors-choice-radio:checked) {
    background: var(--md-surface-container-low, color-mix(in srgb, var(--md-on-surface) 4%, var(--md-surface)));
}

/* Indented to the option's text: 14px padding + 16px radio + 12px gap. */
.connectors-choice-detail {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 0 14px 14px 42px;
}

.connectors-label-note {
    color: var(--md-on-surface-variant, var(--md-on-surface));
    font-weight: 400;
}

/* The chosen option is already open, so only the others react to hover. */
.connectors-choice:not(:has(.connectors-choice-radio:checked)):hover {
    background: var(--md-surface-hover);
}

.connectors-choice:has(.connectors-choice-radio:checked) {
    cursor: default;
}


.connectors-choice-radio {
    flex-shrink: 0;
    width: 16px;
    height: 16px;
    margin: 2px 0 0;
    accent-color: var(--md-primary);
    cursor: pointer;
}

.connectors-choice-radio:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary));
    outline-offset: 2px;
}

.connectors-choice-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.connectors-choice-title {
    color: var(--md-on-surface);
    font-size: 14px;
    font-weight: 500;
    line-height: 20px;
}

.connectors-choice-description {
    color: var(--md-on-surface-variant, var(--md-on-surface));
    font-size: 12px;
    line-height: 18px;
}

.connectors-disclosure {
    display: inline-flex;
    align-items: center;
    align-self: flex-start;
    gap: 4px;
    color: var(--md-on-surface-variant, var(--md-on-surface));
    font-size: 12px;
    line-height: 18px;
    cursor: pointer;
}

.connectors-disclosure:hover {
    color: var(--md-on-surface);
    text-decoration: underline;
    text-underline-offset: 2px;
}

.connectors-disclosure:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary));
    outline-offset: 2px;
    border-radius: var(--md-border-radius-small, 4px);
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

/* Configure: the dashboard's own settings rows, one group per task. */
.connectors-detail {
    display: flex;
    flex-direction: column;
    gap: 20px;
    min-width: 0;
}

.connectors-status-row {
    min-height: 80px;
}

.connectors-permission-row {
    --dashboard-row-inset: 74px;
}

.connectors-confirm-row {
    flex-wrap: wrap;
}

.connectors-clamp {
    display: -webkit-box;
    overflow: hidden;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
}

/* Summary tiles: a logo, what it is, what it can do, and the next action. */
.connectors-page {
    container-type: inline-size;
}

.connectors-section {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
}

.connectors-section-title {
    display: flex;
    align-items: baseline;
    gap: 6px;
    padding-inline: 2px;
    color: var(--md-on-surface);
    font-size: 17px;
    font-weight: 600;
    line-height: 26px;
}

.connectors-section-count {
    color: var(--md-on-surface-variant, var(--md-on-surface));
    font-weight: 500;
}

.connectors-tile {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    gap: 16px;
    align-items: start;
}

.connectors-tile {
    padding: 18px 20px;
    background: var(--md-surface);
    border: var(--md-border-width) solid var(--md-border-color);
    border-radius: var(--md-border-radius-large, var(--md-border-radius));
}

.connectors-tile:focus-visible,
.connectors-detail:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary));
    outline-offset: 2px;
}


.connectors-logo {
    display: grid;
    width: 48px;
    height: 48px;
    place-items: center;
    color: var(--md-on-surface-variant, var(--md-on-surface));
    font-size: 15px;
    font-weight: 600;
    line-height: 1;
    background: var(--md-surface);
    border: var(--md-border-width, 1px) solid var(--md-border-color);
    box-shadow: 0 1px 2px color-mix(in srgb, var(--md-on-surface) 8%, transparent);
    border-radius: var(--md-border-radius, 12px);
    flex-shrink: 0;
    overflow: hidden;
    letter-spacing: 0.02em;
}

.connectors-logo img {
    width: 28px;
    height: 28px;
    object-fit: contain;
}

.connectors-tile-body {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

.connectors-tile-title {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 10px;
}

.connectors-tile-name {
    color: var(--md-on-surface);
    font-size: 15px;
    font-weight: 600;
    line-height: 24px;
    overflow-wrap: anywhere;
}

.connectors-tile-account,
.connectors-tile-meta {
    color: var(--md-on-surface-variant, var(--md-on-surface));
    font-size: 13px;
    line-height: 19px;
    overflow-wrap: anywhere;
}

.connectors-tile-meta {
    display: inline-flex;
    align-items: center;
    gap: 6px;
}

.connectors-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    min-width: 0;
    margin: 0;
    padding: 0;
    list-style: none;
}

.connectors-chip {
    max-width: 16rem;
}

.connectors-chip :deep([data-slot='label']) {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.connectors-tile-error {
    color: var(--md-error);
    font-size: 12px;
    line-height: 18px;
}

.connectors-tile > .connectors-logo {
    grid-row: 1 / span 2;
}

/* Chips and actions share one row under the details; actions stay right-aligned. */
.connectors-tile-foot {
    display: flex;
    flex-wrap: wrap;
    grid-column: 2 / -1;
    align-items: center;
    justify-content: space-between;
    gap: 10px 16px;
    min-width: 0;
}

.connectors-tile-foot > .connectors-tile-actions {
    margin-inline-start: auto;
}

.connectors-tile-controls {
    display: flex;
    align-items: center;
    align-self: start;
    gap: 4px;
    margin: -2px -6px 0 0;
}

.connectors-tile-status {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--md-on-surface-variant, var(--md-on-surface));
}


.connectors-tile-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
}

.connectors-offers {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr));
    gap: 12px;
}

.connectors-offer {
    align-items: center;
}

.connectors-offer .connectors-logo {
    grid-row: auto;
    color: var(--md-primary);
}

/* Narrow panels: the actions move under the details instead of squeezing them. */
@container (max-width: 560px) {
    .connectors-tile > .connectors-logo {
        grid-row: auto;
    }

    .connectors-tile-foot {
        grid-column: 1 / -1;
    }


}

@container (max-width: 360px) {
    .connectors-tile {
        gap: 12px 14px;
        padding: 14px;
    }

    .connectors-logo {
        width: 40px;
        height: 40px;
    }

    .connectors-offer {
        align-items: start;
    }

    .connectors-offer-connect {
        grid-column: 1 / -1;
        justify-self: stretch;
    }

}

</style>
