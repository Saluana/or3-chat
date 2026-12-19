<script setup lang="ts">
import { useIcon } from '~/composables/useIcon';
import { computed, onMounted, onUnmounted, ref, shallowRef, watch, reactive } from 'vue';
import type { ToolCardContext } from '@or3/plugin-sdk/cards';
import { useToolCardChatBridge } from '~/composables/chat/tool-card-chat-bridge';
import { requirePrivateCalendarDraft, staticCalendarConnection } from '~/composables/connectors/useConnectors';
import { cloudCalendarConnection, cloudCalendarOwner, cloudMode, readCloudCalendarReceipt } from '~/utils/connectors/cloud-client';
import { calendarSelectionSchema, invitationForSlot, reviewCalendarSelection, sameCalendarSlot,
    type CalendarResult, type CalendarSelection, type CalendarSlot } from '~/utils/connectors/calendar-actions';
import { approveCalendarWrite, calendarWriteChanged, calendarWriteKey, checkInvitationStatus, mayHaveSent, readCalendarWrite,
    restoreCalendarWrite, type WriteRecord } from '~/utils/connectors/write-actions';
import CalendarInvitationReview, { describeSlot } from './CalendarInvitationReview.vue';
const icons = reactive({
    calendarX: useIcon('connectors.calendar.unavailable'),
    check: useIcon('ui.check'),
    circleAlert: useIcon('connectors.alert'),
});

const props = defineProps<{ card: ToolCardContext; result: CalendarResult; savedPreview?: string }>();
const pendingSelection = shallowRef<{ previous?: CalendarSelection }>();
const selection = computed(() => {
    if (pendingSelection.value) return pendingSelection.value.previous;
    const parsed = calendarSelectionSchema.safeParse(props.card.state);
    return parsed.success ? parsed.data : undefined;
});
const bridge = useToolCardChatBridge();
const key = computed(() => calendarWriteKey(props.card.messageId, props.card.callId, cloudCalendarOwner.value));
const target = computed(() => props.result.kind === 'calendar-times' ? props.result.choices.target : props.result.invitation.target);
const record = shallowRef<WriteRecord | null>(null);
const storageAvailable = ref(false);
const receiptReady = ref(false);
const receiptError = ref('');
const busy = ref(false);
const error = ref('');
function loadRecord() {
    try {
        record.value = readCalendarWrite(key.value);
        storageAvailable.value = true;
    } catch {
        record.value = null;
        storageAvailable.value = false;
    }
}
const localUpdate = (event: Event) => { if ((event as CustomEvent).detail === key.value) loadRecord(); };
const tabUpdate = (event: StorageEvent) => { if (event.key === key.value || event.key === null) loadRecord(); };
async function loadReceipt(signal: AbortSignal) {
    const current = target.value;
    if (!current) return;
    const card = { messageId: props.card.messageId, callId: props.card.callId };
    await restoreCalendarWrite(key.value, signal, () => readCloudCalendarReceipt(current, card, signal));
}
onMounted(() => {
    watch([cloudMode, cloudCalendarOwner, target, key, () => props.card.signal], async ([cloud, owner, current, , signal], _, onCleanup) => {
        receiptReady.value = false;
        receiptError.value = '';
        record.value = null;
        if (!cloud || !current) {
            loadRecord();
            receiptReady.value = true;
            return;
        }
        if (!owner) return;
        const controller = new AbortController();
        onCleanup(() => controller.abort());
        const scopedSignal = AbortSignal.any([controller.signal, signal]);
        try {
            await loadReceipt(scopedSignal);
            if (scopedSignal.aborted) return;
            loadRecord();
            receiptReady.value = true;
        } catch {
            if (!scopedSignal.aborted) receiptError.value = 'Couldn’t load saved invitation status. Reload to try again.';
        }
    }, { immediate: true, flush: 'sync' });
    window.addEventListener(calendarWriteChanged, localUpdate);
    window.addEventListener('storage', tabUpdate);
});
onUnmounted(() => {
    window.removeEventListener(calendarWriteChanged, localUpdate);
    window.removeEventListener('storage', tabUpdate);
});

const times = computed(() => record.value?.choices ??
    (props.result.kind === 'calendar-times' ? props.result.choices : undefined));
const recorded = computed(() => mayHaveSent(record.value) || record.value?.phase === 'sent');
const original = computed(() => {
    const state = selection.value;
    if (cloudMode.value) {
        const draft = reviewCalendarSelection(props.result, state, state?.slot);
        const attempted = record.value;
        if (attempted?.phase === 'taken' && draft && state?.replacementOfferId === attempted.replacementOfferId &&
            sameCalendarSlot(draft.slot, attempted.invitation.slot)) return;
        return draft;
    }
    if (times.value) {
        const slot = state?.slot ?? times.value.slots.find(slot => slot.id === state?.slotId);
        return slot && invitationForSlot(times.value, slot);
    }
    return props.result.kind === 'calendar-invitation' ? props.result.invitation : undefined;
});
const invitation = computed(() => {
    if (recorded.value) return record.value?.invitation;
    if (!original.value || cloudMode.value) return original.value;
    const state = selection.value;
    const text = state?.slotId === original.value.slot.id ? state.text : undefined;
    return text === undefined ? original.value : { ...original.value, text };
});
const canceled = computed(() => selection.value?.canceled === true);
const writable = computed(() => receiptReady.value && storageAvailable.value && Boolean(props.card.callId && props.card.messageId) &&
    Boolean(bridge && bridge.threadId.value && bridge.threadId.value === (invitation.value?.target ?? times.value?.target)?.threadId));
const status = computed(() => {
    if (busy.value && (record.value?.phase === 'approved' || mayHaveSent(record.value))) return 'Checking the invitation…';
    if (record.value?.phase === 'sent') return 'Invitation sent.';
    if (mayHaveSent(record.value)) return 'We couldn’t confirm whether the invitation was sent.';
    if (canceled.value) return 'Invitation canceled.';
    if (record.value?.phase === 'failed' || record.value?.phase === 'approved') return 'Invitation wasn’t sent.';
    return '';
});
const editable = computed(() => writable.value && !recorded.value && !canceled.value);
const picked = computed(() => recorded.value ? invitation.value?.slot.id : selection.value?.slotId);
// Group times by day and show a shared time zone once.
const days = computed(() => {
    const groups = new Map<string, { day: string; zone: string; slots: { slot: CalendarSlot; time: string }[] }>();
    for (const slot of times.value?.slots ?? []) {
        const { day, zone, time } = describeSlot(slot);
        const group = groups.get(day + zone) ?? { day, zone, slots: [] };
        group.slots.push({ slot, time });
        groups.set(day + zone, group);
    }
    return [...groups.values()];
});
const sharedZone = computed(() => {
    const zones = new Set(days.value.map(group => group.zone));
    return zones.size === 1 && days.value.length > 1 ? days.value[0]?.zone : undefined;
});

async function changeState(state: CalendarSelection) {
    if (busy.value || recorded.value || !writable.value) return;
    busy.value = true;
    error.value = '';
    pendingSelection.value = { previous: selection.value };
    try {
        const saved = props.card.setState(state);
        // Publish the selected time and review together once the selection is durable.
        await bridge?.flush(props.card.messageId, props.card.callId);
        if (!(await saved).ok) error.value = 'Couldn’t save your changes.';
    } finally {
        pendingSelection.value = undefined;
        busy.value = false;
    }
}
function pick(slot: CalendarSlot) {
    const offer = record.value;
    return changeState(cloudMode.value && offer?.phase === 'taken'
        ? { slotId: slot.id, slot, replacementOfferId: offer.requestId }
        : { slotId: slot.id });
}
const cloudConnection = (draft: NonNullable<typeof invitation.value>) =>
    cloudCalendarConnection(draft.target, { messageId: props.card.messageId, callId: props.card.callId },
        props.card.signal, props.savedPreview);
async function edit(text: string) {
    const draft = invitation.value;
    if (!draft || busy.value) return;
    if (cloudMode.value) {
        busy.value = true;
        try { await cloudConnection(draft).validateDraft({ ...draft, text }); }
        catch (failure) {
            error.value = failure instanceof Error ? failure.message : 'Couldn’t check the invitation. Try again.';
            return;
        } finally { busy.value = false; }
        if (invitation.value !== draft) return;
    }
    try { requirePrivateCalendarDraft(draft.target, text); }
    catch (failure) {
        error.value = failure instanceof Error ? failure.message : 'Couldn’t verify the invitation.';
        return;
    }
    return changeState({ ...selection.value, slotId: draft.slot.id, text });
}
function cancel() {
    if (invitation.value) {
        const { slot, replacementOfferId } = selection.value ?? {};
        return changeState({ slotId: invitation.value.slot.id, ...(slot && { slot }),
            ...(replacementOfferId && { replacementOfferId }), canceled: true });
    }
}
async function act(check: boolean) {
    const draft = invitation.value;
    const viewed = record.value;
    const currentKey = key.value;
    if (!draft || busy.value || !writable.value || (!check && !editable.value)) return;
    if (!check) {
        try { requirePrivateCalendarDraft(draft.target, draft.text); }
        catch (failure) {
            error.value = failure instanceof Error ? failure.message : 'Couldn’t verify the invitation.';
            return;
        }
    }
    busy.value = true;
    error.value = '';
    try {
        const connection = cloudMode.value
            ? cloudConnection(draft)
            : staticCalendarConnection(draft.target, props.card.signal);
        if (check) await checkInvitationStatus(currentKey, connection);
        else await approveCalendarWrite(currentKey, draft, connection, props.card.signal, viewed,
            cloudMode.value ? selection.value?.replacementOfferId : undefined);
        if (cloudMode.value && key.value === currentKey) await loadReceipt(props.card.signal);
    } catch {
        error.value = 'Couldn’t save or check the invitation.';
    } finally {
        if (key.value === currentKey) loadRecord();
        busy.value = false;
    }
}
</script>

<template>
    <div v-theme="{ identifier: 'message.connector-calendar', context: 'message' }" class="connector-calendar not-prose text-sm">
        <p v-if="cloudMode && !receiptReady && !receiptError" role="status" class="or3-loading-delay calendar-note">
            Loading saved invitation…
        </p>
        <section v-if="times && (!cloudMode || (receiptReady && !recorded))" role="group" aria-label="Available times" class="calendar-times">
            <p v-if="record?.phase === 'taken' && !original" role="status" class="calendar-note">
                <UIcon :name="icons.calendarX" class="calendar-note-icon text-warning" aria-hidden="true" />
                <span>{{ times.slots.length ? 'That time was taken. Choose another time.' : 'That time was taken. No other times are available.' }}</span>
            </p>
            <p v-else-if="!times.slots.length" class="calendar-note">
                <UIcon :name="icons.calendarX" class="calendar-note-icon" aria-hidden="true" />
                <span>No times are available.</span>
            </p>
            <p v-if="sharedZone" class="calendar-day">{{ sharedZone }}</p>
            <div v-for="group in days" :key="group.day + group.zone" class="calendar-group">
                <p class="calendar-day">{{ sharedZone ? group.day : group.day + ' · ' + group.zone }}</p>
                <ul class="calendar-options">
                    <li v-for="{ slot, time } in group.slots" :key="slot.id">
                        <UButton v-if="times.target" color="neutral" variant="outline"
                            :leading-icon="picked === slot.id ? icons.check : undefined"
                            class="calendar-slot max-w-full whitespace-normal text-start tabular-nums"
                            :aria-label="'Pick ' + group.day + ', ' + time + ' · ' + group.zone"
                            :aria-pressed="picked === slot.id"
                            :disabled="busy || recorded || !writable" @click="pick(slot)">
                            {{ time }}
                        </UButton>
                        <span v-else class="calendar-time">{{ time }}</span>
                    </li>
                </ul>
            </div>
        </section>
        <CalendarInvitationReview v-if="invitation && (!cloudMode || receiptReady)" :invitation="invitation" :status="status"
            :editable="editable" :busy="busy" :can-check="writable && mayHaveSent(record)"
            @edit="edit" @cancel="cancel" @approve="act(false)" @check="act(true)" />
        <p v-if="error || receiptError || (receiptReady && !storageAvailable)" role="alert" class="calendar-note calendar-alert">
            <UIcon :name="icons.circleAlert" class="calendar-note-icon" aria-hidden="true" />
            <span>{{ error || receiptError || 'Saved invitation details are unavailable.' }}</span>
        </p>
    </div>
</template>

<style scoped>
.connector-calendar {
    display: grid;
    gap: 12px;
    min-width: 0;
    margin-block: 6px 10px;
}

.connector-calendar p {
    margin: 0;
}

.calendar-times {
    display: grid;
    gap: 8px;
    min-width: 0;
}

.calendar-group {
    display: grid;
    gap: 6px;
    min-width: 0;
}

.calendar-day {
    color: var(--md-on-surface-variant);
    overflow-wrap: anywhere;
}

.calendar-options {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.calendar-options li {
    min-width: 0;
    max-width: 100%;
}

/* The chosen time keeps a clear filled, outlined state, including after it is sent. */
.calendar-slot[aria-pressed="true"] {
    background: var(--md-surface-container-high);
    box-shadow: inset 0 0 0 2px var(--md-on-surface);
    color: var(--md-on-surface);
    font-weight: 600;
}

.calendar-slot[aria-pressed="true"]:disabled {
    opacity: 1;
}

.calendar-slot:focus-visible {
    outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary));
    outline-offset: 2px;
}

.calendar-time {
    display: inline-block;
    padding: 4px 10px;
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
    background: var(--md-surface-container-low);
    color: var(--md-on-surface);
    font-variant-numeric: tabular-nums;
}

.calendar-note {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    color: var(--md-on-surface);
}

.calendar-note-icon {
    flex-shrink: 0;
    width: 1rem;
    height: 1rem;
    margin-top: 2px;
}

.calendar-alert {
    color: var(--md-error);
}
</style>
