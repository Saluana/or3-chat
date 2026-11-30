<script lang="ts">
import { calendarSlotOffset, type CalendarSlot } from '~/utils/connectors/calendar-actions';

/** Splits a slot into a day, a time range and a readable time zone, for display only. */
export function describeSlot(slot: CalendarSlot) {
    const start = Date.parse(slot.start);
    const end = Date.parse(slot.end);
    const day = new Intl.DateTimeFormat('en-US', {
        timeZone: slot.timeZone, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
    });
    const time = new Intl.DateTimeFormat('en-US', { timeZone: slot.timeZone, hour: 'numeric', minute: '2-digit' });
    const dated = new Intl.DateTimeFormat('en-US', {
        timeZone: slot.timeZone, month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
    });
    const zone = new Intl.DateTimeFormat('en-US', { timeZone: slot.timeZone, timeZoneName: 'short' })
        .formatToParts(start).find(part => part.type === 'timeZoneName')?.value;
    const offset = calendarSlotOffset(slot);
    const sameDay = day.format(start) === day.format(end);
    const range = `${time.format(start)} – ${sameDay ? time.format(end) : dated.format(end)}`;
    const fullTime = offset ? `${range} (${offset})` : range;
    return {
        day: day.format(start),
        time: fullTime,
        zone: zone && zone !== slot.timeZone ? `${zone} (${slot.timeZone})` : slot.timeZone,
    };
}
</script>

<script setup lang="ts">
import { useIcon } from '~/composables/useIcon';
import { computed, nextTick, ref, useId, watch, reactive } from 'vue';
import { readInvitationText, type Invitation } from '~/utils/connectors/calendar-actions';
const icons = reactive({
    calendarPlus: useIcon('connectors.calendar.add'),
    circleAlert: useIcon('connectors.alert'),
    circleCheck: useIcon('connectors.success'),
    circleMinus: useIcon('connectors.skipped'),
    circleX: useIcon('connectors.failed'),
    loaderCircle: useIcon('ui.loading'),
    refreshCw: useIcon('ui.refresh'),
    send: useIcon('connectors.send'),
});

const props = defineProps<{
    invitation: Invitation; status: string; editable: boolean; canCheck: boolean; busy: boolean;
}>();
const emit = defineEmits<{ edit: [text: string]; cancel: []; approve: []; check: [] }>();
const editing = ref(false);
const draft = ref('');
const textId = useId();
const editId = useId();
const titleId = useId();
const restoreEditFocus = ref(false);
watch([restoreEditFocus, () => props.busy], ([restore, busy]) => {
    if (!restore || busy) return;
    restoreEditFocus.value = false;
    if (document.activeElement === document.body) document.getElementById(editId)?.focus();
}, { flush: 'post' });
const textAreaProps = useThemeOverrides({
    component: 'textarea', context: 'message', identifier: 'message.calendar-invitation-text', isNuxtUI: true,
});
const when = computed(() => describeSlot(props.invitation.slot));
// Shows progress on the button that started the current save, send or check.
const pending = ref<'approve' | 'check' | 'cancel' | 'edit'>();
watch(() => props.invitation, () => { editing.value = false; });
watch(() => props.busy, busy => { if (!busy) pending.value = undefined; });

const statusTones: Record<string, [icon: string, tone: string]> = {
    'Invitation sent.': [icons.circleCheck, 'text-success'],
    'Checking the invitation…': [icons.loaderCircle, 'motion-safe:animate-spin'],
    'We couldn’t confirm whether the invitation was sent.': [icons.circleAlert, 'text-warning'],
    'Invitation wasn’t sent.': [icons.circleX, 'text-error'],
};
const statusTone = computed(() => statusTones[props.status] ?? [icons.circleMinus, '']);

async function track(action: NonNullable<typeof pending.value>) {
    pending.value = action;
    await nextTick();
    if (!props.busy) pending.value = undefined;
}
function approve(event: MouseEvent) {
    if (!event.isTrusted) return;
    emit('approve');
    void track('approve');
}
function check() {
    emit('check');
    void track('check');
}
function cancel() {
    emit('cancel');
    void track('cancel');
}
async function startEdit() {
    draft.value = props.invitation.text;
    editing.value = true;
    await nextTick();
    document.getElementById(textId)?.focus();
}
function finishEditing() {
    editing.value = false;
    restoreEditFocus.value = true;
}
function reviewChanges() {
    const text = readInvitationText(draft.value);
    if (!text) return;
    finishEditing();
    emit('edit', text);
    void track('edit');
}
</script>

<template>
    <section v-theme="{ identifier: 'message.calendar-review', context: 'message' }" role="group" :aria-labelledby="titleId" class="calendar-review">
        <p :id="titleId" class="calendar-review-title">
            <UIcon :name="icons.calendarPlus" class="size-4 shrink-0 text-[var(--md-on-surface-variant)]" aria-hidden="true" />
            <span>{{ status === 'Invitation sent.' ? 'Invitation details' : 'Review invitation' }}</span>
        </p>
        <div class="calendar-review-body">
            <dl class="calendar-facts">
                <div><dt>From</dt><dd>{{ invitation.account ?? invitation.target.service }}</dd></div>
                <div><dt>Where</dt><dd>{{ invitation.destination }}</dd></div>
                <div v-if="invitation.organizer !== invitation.account"><dt>Organizer</dt><dd>{{ invitation.organizer }}</dd></div>
                <div><dt>Guest</dt><dd>{{ invitation.guest }}</dd></div>
                <div>
                    <dt>{{ canCheck ? 'Selected time' : 'When' }}</dt>
                    <dd>
                        <span class="block">{{ when.day }} · <span class="inline-block">{{ when.time }}</span></span>
                        <span class="block text-[var(--md-on-surface-variant)]">{{ when.zone }}</span>
                    </dd>
                </div>
            </dl>
            <template v-if="editing && editable">
                <div class="calendar-edit">
                    <label :for="textId" class="calendar-label">Invitation text</label>
                    <UTextarea v-bind="textAreaProps" :id="textId" v-model="draft" :rows="3" autoresize :maxrows="10" maxlength="2000"
                        class="w-full" />
                </div>
                <div class="calendar-controls">
                    <UButton :disabled="busy || !readInvitationText(draft)" @click="reviewChanges">Review changes</UButton>
                    <UButton :disabled="busy" color="neutral" variant="outline" @click="finishEditing">Discard edits</UButton>
                </div>
            </template>
            <template v-else>
                <p class="calendar-message">{{ invitation.text }}</p>
                <div v-if="editable" class="calendar-controls calendar-approval">
                    <UButton :disabled="busy" :loading="busy && pending === 'approve'" :icon="icons.send"
                        @click="approve">Send invitation</UButton>
                    <UButton :disabled="busy" :loading="busy && pending === 'edit'" color="neutral" variant="outline"
                        :id="editId" aria-label="Edit invitation" @click="startEdit">Edit</UButton>
                    <UButton :disabled="busy" :loading="busy && pending === 'cancel'" color="neutral" variant="outline"
                        aria-label="Cancel invitation" @click="cancel">Cancel</UButton>
                </div>
            </template>
            <p v-if="status" role="status" class="calendar-status">
                <UIcon :name="statusTone[0]" class="size-4 shrink-0" :class="statusTone[1] || 'text-[var(--md-on-surface-variant)]'"
                    aria-hidden="true" />
                <span>{{ status }}</span>
            </p>
            <div v-if="canCheck" class="calendar-controls">
                <UButton :disabled="busy" :loading="busy && pending === 'check'" color="neutral" variant="outline"
                    :icon="icons.refreshCw" @click="check">
                    Check invitation status
                </UButton>
            </div>
        </div>
    </section>
</template>

<style scoped>
.calendar-review {
    display: grid;
    gap: 6px;
    min-width: 0;
    overflow-wrap: anywhere;
    container-type: inline-size;
}

.calendar-review p {
    margin: 0;
}

.calendar-review-title {
    display: flex;
    align-items: center;
    gap: 8px;
    padding-block: 4px;
    color: var(--md-on-surface);
    font-weight: 600;
}

/* Matches the connector source card: one quiet rule under the icon instead of a boxed card. */
.calendar-review-body {
    display: grid;
    gap: 12px;
    min-width: 0;
    margin-left: 8px;
    padding: 2px 0 4px 20px;
    border-left: var(--md-border-width-subtle, var(--md-border-width)) solid var(--md-outline-variant);
}

.calendar-facts {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    column-gap: 16px;
    row-gap: 6px;
    margin: 0;
}

.calendar-facts > div {
    display: grid;
    grid-column: 1 / -1;
    grid-template-columns: subgrid;
    align-items: baseline;
}

.calendar-facts dt {
    margin: 0;
    color: var(--md-on-surface-variant);
}

.calendar-facts dd {
    min-width: 0;
    margin: 0;
    color: var(--md-on-surface);
}

/* Narrow replies put each label above its value. */
@container (max-width: 20rem) {
    .calendar-review-body {
        margin-left: 0;
        padding-left: 0;
        border-left: 0;
    }

    .calendar-approval > :first-child {
        flex-basis: 100%;
        justify-content: center;
    }

    .calendar-approval > :not(:first-child) {
        flex: 1;
        justify-content: center;
    }

    .calendar-facts {
        grid-template-columns: minmax(0, 1fr);
        row-gap: 8px;
    }
}

.calendar-message {
    padding: 8px 12px;
    border-radius: var(--md-border-radius-small, var(--md-border-radius));
    background: var(--md-surface-container-low);
    color: var(--md-on-surface);
    white-space: pre-wrap;
}

.calendar-edit {
    display: grid;
    gap: 4px;
}

.calendar-label {
    color: var(--md-on-surface-variant);
}

.calendar-controls {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
}

.calendar-review :deep(:is(button, textarea):focus-visible) {
    outline: var(--app-focus-ring-width, 2px) solid var(--md-focus-ring, var(--md-primary));
    outline-offset: 2px;
}

.calendar-status {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    color: var(--md-on-surface);
}

.calendar-status > :first-child {
    margin-top: 2px;
}
</style>
