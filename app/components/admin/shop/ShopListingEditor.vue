<template>
    <AppModal
        :open="open"
        size="lg"
        :title="listing ? `Edit ${listing.name}` : `Add a ${one}`"
        :dismissible="!saving"
        @update:open="(value: boolean) => { if (!value) void cancel(); }"
        @after:leave="emit('closed')"
    >
        <form :id="formId" class="editor" novalidate @submit.prevent="submit">
            <div class="min-w-0 space-y-5">
                <!-- The service comes first, because checking it answers the rest. -->
                <div v-if="kind === 'connector'" class="space-y-3">
                    <UFormField label="Web address" name="url" :error="errors.url" help="The service’s MCP address. Its help pages usually list it.">
                        <div class="flex gap-2">
                            <UInput v-model="form.url" inputmode="url" autocomplete="off" spellcheck="false" maxlength="2048" :placeholder="ADDRESS_EXAMPLE" class="min-w-0 flex-1" autofocus @change="check" />
                            <UButton color="neutral" variant="soft" :loading="checking" :disabled="!form.url.trim()" @click="check">Check</UButton>
                        </div>
                    </UFormField>
                    <div role="status" class="empty:hidden">
                        <UAlert v-if="checkNote" :color="checkNote.color" variant="soft" :icon="checkNote.color === 'success' ? 'i-lucide-check' : 'i-lucide-info'" :title="checkNote.title" :description="checkNote.description" data-testid="connector-check" />
                    </div>
                    <URadioGroup v-model="form.signIn" legend="Sign-in" :items="SIGN_IN" color="neutral" variant="card" />
                    <div v-if="form.signIn === 'members' && (form.clientId || needsClientId || checked?.status === 'key-only')" class="space-y-3">
                        <UFormField label="Sign-in client ID" :hint="needsClientId ? undefined : 'Optional'" :help="`Register OR3 with the service using the return address ${origin}/api/connectors/oauth, then paste the ID it gives you.`">
                            <UInput v-model="form.clientId" autocomplete="off" spellcheck="false" maxlength="512" class="w-full" />
                        </UFormField>
                        <UFormField v-if="form.clientId" label="Sign-in web address" name="issuer" hint="If different" :error="issuerError || undefined">
                            <UInput v-model="form.issuer" inputmode="url" autocomplete="off" spellcheck="false" maxlength="2048" class="w-full" @change="check" />
                        </UFormField>
                    </div>
                </div>

                <UFormField label="Name" name="name" :error="errors.name">
                    <UInput v-model="form.name" maxlength="80" :placeholder="kind === 'prompt' ? 'Friendly editor' : 'Notion'" class="w-full" :autofocus="kind === 'prompt'" />
                </UFormField>
                <UFormField label="Short description" name="summary" :error="errors.summary" :hint="`${form.summary.length}/200`">
                    <UInput v-model="form.summary" maxlength="200" :placeholder="kind === 'prompt' ? 'Fixes grammar and keeps your voice.' : 'Search and update your pages from a chat.'" class="w-full" />
                </UFormField>
                <UFormField v-if="kind === 'prompt'" label="Prompt" name="text" :error="errors.text" help="People can read all of it before adding it, and edit their own copy.">
                    <UTextarea v-model="form.text" :rows="8" autoresize :maxrows="18" :maxlength="SHOP_PROMPT_MAX_LENGTH" placeholder="You are a friendly editor. When someone shares their writing…" class="w-full" />
                </UFormField>

                <fieldset>
                    <legend class="mb-2 text-sm font-medium">Icon</legend>
                    <div class="icon-grid">
                        <label v-for="name in icons" :key="name" class="icon-choice" :title="iconLabel(name)">
                            <input v-model="chosenIcon" type="radio" :name="`${formId}-icon`" :value="name" class="sr-only" :aria-label="iconLabel(name)">
                            <UIcon :name="`i-${name.replace(':', '-')}`" class="size-5" aria-hidden="true" />
                        </label>
                    </div>
                    <div class="mt-3 flex flex-wrap items-center gap-2">
                        <label class="logo-picker">
                            <UIcon name="i-lucide-upload" class="size-4 shrink-0" aria-hidden="true" />{{ logo ? 'Replace logo' : 'Upload a logo' }}
                            <input ref="logoInput" type="file" class="sr-only" :accept="LOGO_FILE_TYPES.join(',')" :aria-describedby="logoError ? `${formId}-logo-error` : undefined" @change="chooseLogo">
                        </label>
                        <UButton v-if="logo" color="neutral" variant="ghost" @click="removeLogo">Remove logo</UButton>
                    </div>
                    <p v-if="logoError" :id="`${formId}-logo-error`" role="alert" class="mt-2 text-sm font-medium text-(--ui-error)">{{ logoError }}</p>
                </fieldset>

                <div class="grid gap-5 sm:grid-cols-2">
                    <UFormField label="Category"><USelect v-model="form.categoryId" :items="groupItems(taxonomy.categories)" class="w-full" /></UFormField>
                    <UFormField v-if="taxonomy.tags.length" label="Tags" hint="Optional">
                        <USelectMenu v-model="form.tagIds" :items="groupItems(taxonomy.tags)" value-key="value" multiple placeholder="Choose tags" class="w-full ring-default" />
                    </UFormField>
                </div>

                <details :open="hasExtras" class="or3-details rounded-[var(--md-border-radius)] border border-[var(--md-outline-variant)]">
                    <summary class="cursor-pointer px-4 py-3 text-sm font-medium">More details <span class="font-normal text-[var(--md-on-surface-variant)]">(optional)</span></summary>
                    <div class="space-y-5 px-4 pb-4">
                        <UFormField label="About" help="Shown on its page, below the short description.">
                            <UTextarea v-model="form.description" :rows="4" autoresize :maxrows="12" :maxlength="5000" class="w-full" />
                        </UFormField>
                        <UFormField label="Made by"><UInput v-model="form.publisherName" maxlength="80" class="w-full" /></UFormField>
                        <UFormField label="Outside costs" help="Say so if people need a paid account somewhere else.">
                            <UInput v-model="form.costNote" maxlength="500" :placeholder="kind === 'connector' ? 'Needs a Notion account.' : ''" class="w-full" />
                        </UFormField>
                    </div>
                </details>
                <USwitch v-model="form.listed" label="Show in the Shop" />
            </div>

            <aside class="preview" aria-label="Card preview">
                <p class="mb-2 text-sm font-medium">Preview</p>
                <ShopCard :plugin="preview" preview />
            </aside>
        </form>

        <UAlert v-if="failure" ref="failureAlert" role="alert" class="mt-5" color="error" variant="soft" title="Not saved" :description="failure.message">
            <template v-if="failure.stale" #actions><UButton color="neutral" variant="outline" @click="emit('stale')">Load the latest version</UButton></template>
        </UAlert>

        <template #footer>
            <UButton color="neutral" variant="ghost" size="modal" :disabled="saving" @click="cancel">Cancel</UButton>
            <UButton type="submit" :form="formId" size="modal" :loading="saving" :disabled="saving || readingLogo || failure?.stale">{{ listing ? 'Save changes' : form.listed ? 'Add to Shop' : 'Save as hidden' }}</UButton>
        </template>
    </AppModal>
</template>

<script setup lang="ts">
import type { AdminShopListing } from '~~/server/api/admin/shop/offers/index.get';
import {
    DEFAULT_LISTING_ICON, SHOP_KIND_LABELS, SHOP_LISTING_ICONS, SHOP_PROMPT_MAX_LENGTH, SHOP_PROMPT_MAX_LINES,
    type ConnectorCheck, type ShopListingChange, type ShopListingKind,
} from '~~/shared/shop/listings';
import type { ShopGroup, ShopTaxonomy } from '~~/shared/shop/storefront';
import ShopCard from '~/components/shop/ShopCard.vue';
import type { ShopCardItem } from '~/components/shop/shop-ui';
import AppModal from '~/components/ui/AppModal.vue';
import { ADMIN_HEADERS } from '~/composables/admin/useAdminExtensions';
import { useConfirmDialog } from '~/composables/admin/useConfirmDialog';
import { shopAdminError } from '~/utils/admin/shop-offers';
import { LOGO_FILE_TYPES, readLogo } from '~/utils/admin/shop-logo';

/** Mounted again for every listing, so nothing carries over from an earlier one. */
const props = defineProps<{ open: boolean; kind: ShopListingKind; listing: AdminShopListing | null; taxonomy: ShopTaxonomy }>();
const emit = defineEmits<{ 'update:open': [value: boolean]; saved: [message: string, isNew: boolean]; stale: []; closed: [] }>();

// Kept out of the template: vue-tsc reads the slashes in a static attribute as a comment.
const ADDRESS_EXAMPLE = 'https://mcp.example.com/mcp';
const SIGN_IN = [
    { value: 'members', label: 'Each person signs in', description: 'With their own account or key.' },
    { value: 'none', label: 'No sign-in needed', description: 'The service is open to everyone.' },
];
const formId = useId();
const one = SHOP_KIND_LABELS[props.kind].one.toLowerCase();
const origin = window.location.origin;
const { confirm } = useConfirmDialog();
const groupItems = (groups: readonly ShopGroup[]) => groups.map(({ id, name }) => ({ value: id, label: name }));
const icons = [DEFAULT_LISTING_ICON[props.kind], ...SHOP_LISTING_ICONS.slice(2)];
const iconLabel = (name: string) => name.replace('lucide:', '').replaceAll('-', ' ');

const existing = props.listing;
const connector = existing?.kind === 'connector' ? existing.connector : null;
const form = reactive({
    name: existing?.name ?? '',
    summary: existing?.summary ?? '',
    description: existing?.description ?? '',
    publisherName: existing?.publisherName ?? '',
    costNote: existing?.externalCostNote ?? '',
    icon: SHOP_LISTING_ICONS.find((name) => name === existing?.icon.name) ?? DEFAULT_LISTING_ICON[props.kind],
    /** A new logo, null to remove the saved one, undefined to keep it. */
    image: undefined as string | null | undefined,
    categoryId: existing?.category ?? 'other',
    tagIds: existing?.tags.map(({ id }) => id) ?? [],
    listed: existing?.listed ?? true,
    text: existing?.kind === 'prompt' ? existing.text : '',
    url: connector?.url ?? '',
    signIn: connector?.signIn ?? 'members' as const,
    clientId: connector?.clientId ?? '',
    issuer: connector?.issuer ?? '',
});
const original = JSON.stringify(form);
const hasExtras = Boolean(existing?.description || existing?.publisherName || existing?.externalCostNote);
const requestId = crypto.randomUUID();
const saving = ref(false);
const failure = ref<{ message: string; stale: boolean } | null>(null);
const failureAlert = useTemplateRef<{ $el: HTMLElement }>('failureAlert');
const tried = ref(false);
const addressError = ref('');
const issuerError = ref('');
const errors = computed(() => tried.value ? {
    name: form.name.trim() ? undefined : 'Give it a name.',
    summary: form.summary.trim() ? undefined : 'Say what it does in one sentence.',
    text: !form.text.trim() ? 'Write the prompt.' : form.text.split('\n').length > SHOP_PROMPT_MAX_LINES ? `Use ${SHOP_PROMPT_MAX_LINES.toLocaleString()} lines or fewer.` : undefined,
    url: addressError.value || (form.url.trim() ? undefined : 'Enter the service’s address.'),
} : { url: addressError.value || undefined });
watch(() => form.url, () => {
    addressError.value = '';
    checked.value = null;
});
watch(() => form.issuer, () => { issuerError.value = ''; });

const logo = computed(() => form.image === undefined ? existing?.icon.image : form.image ?? undefined);
const preview = computed((): ShopCardItem => ({
    ...(props.kind === 'prompt' ? { kind: 'prompt' } : { kind: 'connector', connector: { url: form.url } }),
    pluginId: existing?.pluginId ?? props.kind,
    name: form.name.trim() || 'Name',
    summary: form.summary.trim() || 'Short description',
    publisherName: form.publisherName.trim(),
    category: form.categoryId,
    externalCostNote: form.costNote.trim() || null,
    icon: { name: form.icon, image: logo.value },
}));

const logoInput = useTemplateRef<HTMLInputElement>('logoInput');
const logoError = ref('');
const readingLogo = ref(false);
/** Only the latest choice counts, whichever file is ready first. */
let logoChoice = 0;
function setLogo(image?: string | null) {
    logoChoice++;
    readingLogo.value = false;
    form.image = image;
}
async function chooseLogo(event: Event) {
    const field = event.target as HTMLInputElement;
    const file = field.files?.[0];
    // Let the same file be chosen again after an error or removal.
    field.value = '';
    if (!file) return;
    logoError.value = '';
    const choice = ++logoChoice;
    readingLogo.value = true;
    try {
        const image = await readLogo(file);
        if (choice === logoChoice) setLogo(image);
    } catch (error) {
        if (choice !== logoChoice) return;
        readingLogo.value = false;
        logoError.value = (error as Error).message;
    }
}
function removeLogo() {
    setLogo(existing?.icon.image ? null : undefined);
    // The button that had focus is gone.
    logoInput.value?.focus();
}
/** A logo and an icon replace each other, so only one is ever shown as chosen. */
const chosenIcon = computed({
    get: () => logo.value ? undefined : form.icon,
    set: (icon) => {
        if (!icon) return;
        form.icon = icon;
        setLogo(existing?.icon.image ? null : undefined);
    },
});

const checking = ref(false);
const checked = ref<ConnectorCheck | null>(null);
const needsClientId = computed(() => checked.value?.status === 'sign-in' && checked.value.needsClientId);
let checkId = 0;
async function check() {
    const url = form.url.trim();
    if (!url) return;
    const issuer = (form.clientId.trim() && form.issuer.trim()) || undefined;
    const current = ++checkId;
    checking.value = true;
    addressError.value = '';
    try {
        const answer = await $fetch<ConnectorCheck, '/api/admin/shop/connector-check'>('/api/admin/shop/connector-check', { method: 'POST', headers: ADMIN_HEADERS, body: { url, issuer } });
        if (current !== checkId || form.url.trim() !== url) return;
        if (answer.status === 'invalid-address') {
            addressError.value = 'Enter the service’s full https:// address.';
            return;
        }
        checked.value = answer;
        if (answer.status === 'open') form.signIn = 'none';
        else if (answer.status === 'sign-in' || answer.status === 'key-only') form.signIn = 'members';
        form.name ||= nameFromAddress(url);
    } catch (error) {
        if (current === checkId) addressError.value = shopAdminError(error, 'The address could not be checked. Try again.').message;
    } finally {
        if (current === checkId) checking.value = false;
    }
}
/** "https://mcp.notion.com/mcp" → "Notion" */
function nameFromAddress(url: string): string {
    const name = new URL(url).hostname.split('.').slice(0, -1).filter((part) => !['www', 'mcp', 'api'].includes(part)).pop() ?? '';
    return name.charAt(0).toLocaleUpperCase() + name.slice(1);
}
const checkNote = computed((): { color: 'success' | 'warning'; title: string; description: string } | null => {
    const answer = checked.value;
    switch (answer?.status) {
        case 'open': return { color: 'success', title: 'It works, and nobody needs to sign in', description: answer.actions.length ? `Actions: ${answer.actions.slice(0, 6).join(', ')}${answer.actions.length > 6 ? ` and ${answer.actions.length - 6} more` : ''}.` : 'It offers no actions right now.' };
        case 'sign-in': return answer.needsClientId && !form.clientId.trim()
            ? { color: 'warning', title: 'People can sign in once you add a client ID', description: 'This service doesn’t let apps register themselves.' }
            : { color: 'success', title: 'Found it. People sign in with their own account', description: 'Connect it once yourself before you share it widely.' };
        case 'key-only': return { color: 'warning', title: 'People need their own key', description: 'This service has no sign-in page OR3 can use. Each person pastes a key from their account. If it signs people in through another address, add its client ID below.' };
        case 'incompatible': return { color: 'warning', title: 'This doesn’t look like an MCP address', description: 'Check the service’s help pages for the address it gives to AI apps.' };
        case 'unreachable': return { color: 'warning', title: 'The service didn’t answer', description: 'Check the address, or try again in a moment.' };
        default: return null;
    }
});

async function submit() {
    if (saving.value || readingLogo.value) return;
    tried.value = true;
    failure.value = null;
    const fields = props.kind === 'prompt' ? ['name', 'summary', 'text'] as const : ['url', 'name', 'summary'] as const;
    if (fields.some((field) => errors.value[field])) {
        await nextTick();
        document.getElementById(formId)?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
        return;
    }
    saving.value = true;
    // The check also settles how people sign in. Saving again accepts a warning it gave.
    if (props.kind === 'connector' && form.url !== connector?.url && !checked.value) {
        await check();
        if (checkNote.value?.color !== 'success') {
            saving.value = false;
            return;
        }
    }
    const common = {
        name: form.name, summary: form.summary, description: form.description, publisherName: form.publisherName,
        externalCostNote: form.costNote.trim() || null, icon: form.icon,
    };
    const signsIn = form.signIn === 'members';
    const body: ShopListingChange = {
        action: 'save', id: existing?.pluginId ?? null, requestId, expectedRevision: existing?.revision ?? 0, listed: form.listed,
        content: props.kind === 'prompt' ? { kind: 'prompt', ...common, text: form.text } : {
            kind: 'connector', ...common,
            connector: {
                url: form.url, signIn: form.signIn,
                clientId: (signsIn && form.clientId.trim()) || undefined,
                issuer: (signsIn && form.clientId.trim() && form.issuer.trim()) || undefined,
            },
        },
        image: form.image, categoryId: form.categoryId, tagIds: form.tagIds,
        expectedGroups: existing ? { categoryId: existing.category, tagIds: existing.tags.map(({ id }) => id) } : undefined,
    };
    try {
        await $fetch<unknown, '/api/admin/shop/listings'>('/api/admin/shop/listings', { method: 'POST', headers: ADMIN_HEADERS, body });
        const name = form.name.trim();
        emit('saved', existing ? `${name} was saved.` : form.listed ? `${name} is in the Shop.` : `${name} is saved and hidden.`, !existing);
    } catch (error) {
        const { code, message } = shopAdminError(error, 'Nothing was saved. Try again.');
        if (code === 'connector_url') addressError.value = message;
        if (code === 'connector_issuer') issuerError.value = message;
        failure.value = { message, stale: code === 'listing_conflict' || code === 'listing_missing' };
        await nextTick();
        failureAlert.value?.$el.scrollIntoView({ block: 'nearest' });
    } finally {
        saving.value = false;
    }
}

let closing = false;
async function cancel() {
    if (saving.value || closing) return;
    closing = true;
    try {
        if (JSON.stringify(form) === original || await confirm({
            title: 'Discard your changes?',
            message: existing ? 'The saved version stays as it is.' : `This ${one} has not been saved.`,
            confirmText: 'Discard changes',
            danger: true,
        })) emit('update:open', false);
    } finally {
        closing = false;
    }
}
</script>

<style scoped>
.editor {
    display: grid;
    gap: 1.5rem;
}

@media (min-width: 48rem) {
    .editor {
        grid-template-columns: minmax(0, 1fr) 15rem;
        gap: 2rem;
    }

    .preview {
        position: sticky;
        top: 0;
        align-self: start;
    }
}

.icon-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(2.75rem, 1fr));
    gap: 0.375rem;
}

.icon-choice {
    position: relative;
    display: grid;
    place-items: center;
    min-height: 2.75rem;
    border: 1px solid var(--md-outline-variant);
    border-radius: var(--md-border-radius);
    cursor: pointer;
}

.icon-choice:hover,
.logo-picker:hover {
    background: var(--md-surface-container);
}

.icon-choice:has(:checked) {
    border-color: var(--md-on-surface);
    box-shadow: inset 0 0 0 1px var(--md-on-surface);
}

.icon-choice:has(:focus-visible),
.logo-picker:has(:focus-visible) {
    outline: 2px solid var(--ui-primary);
    outline-offset: 2px;
}

.logo-picker {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    min-height: 2.75rem;
    padding: 0.5rem 0.875rem;
    border: 1px solid var(--md-outline-variant);
    border-radius: var(--md-border-radius);
    font-size: 0.875rem;
    font-weight: 500;
    cursor: pointer;
}
</style>
