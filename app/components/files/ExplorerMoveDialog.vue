<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, useId, watch } from 'vue';
import AppModal from '~/components/ui/AppModal.vue';

const open = defineModel<boolean>({ required: true });
const props = defineProps<{
    label: string;
    folders: { id: string; path: string; disabled?: boolean }[];
    busy: boolean;
    error?: string;
    createFolder?: (name: string, parent: string | null) => Promise<string>;
}>();
const emit = defineEmits<{ afterLeave: []; move: [id: string | null] }>();
const search = ref('');
const destination = ref('');
const radioGroup = useId();
const createdFolder = shallowRef<{ id: string; path: string }>();
const folderName = ref('');
const adding = ref(false);
const saving = ref(false);
const localError = ref('');
let opening = 0;
// The parent clears its destination list on close. Latch the last open
// snapshot before either prop can be changed by the closing render.
const visibleFolders = shallowRef(props.folders);
watch([open, () => props.folders], ([active, folders]) => {
    if (!active) return;
    visibleFolders.value = folders;
    if (createdFolder.value && folders.some(folder => folder.id === createdFolder.value?.id)) {
        createdFolder.value = undefined;
    }
});
function afterLeave() {
    if (open.value) return;
    visibleFolders.value = [];
    emit('afterLeave');
}
const results = computed<typeof props.folders>(() => {
    const query = search.value.trim().toLocaleLowerCase();
    const folders = createdFolder.value ? [createdFolder.value, ...visibleFolders.value] : visibleFolders.value;
    return folders.filter(folder => folder.path.toLocaleLowerCase().includes(query));
});
const selectedFolder = computed(() => results.value.find(folder => folder.id === destination.value));
const canTarget = computed(() => !destination.value || (!!selectedFolder.value && !selectedFolder.value.disabled));
const destinationLabel = computed(() => destination.value ? selectedFolder.value?.path : props.label + ' root');
const canMove = computed(() => open.value && !props.busy && !adding.value && !saving.value && canTarget.value);
function move() {
    if (canMove.value) emit('move', destination.value || null);
}
function cancelFolder() {
    adding.value = false;
    folderName.value = '';
    localError.value = '';
}
async function submitFolder() {
    if (!open.value || !adding.value || !canTarget.value || props.busy || !props.createFolder || saving.value || !folderName.value.trim()) return;
    saving.value = true;
    localError.value = '';
    const owner = opening;
    try {
        const name = folderName.value.trim();
        const path = destination.value ? destinationLabel.value + ' / ' + name : name;
        const created = await props.createFolder(name, destination.value || null);
        if (owner !== opening) return;
        // The write may finish before the live tree refresh. Show the actual
        // selected path until the tree takes over, including later deletions.
        createdFolder.value = visibleFolders.value.some(folder => folder.id === created)
            ? undefined : { id: created, path };
        destination.value = created;
        search.value = '';
        adding.value = false;
        folderName.value = '';
    } catch (cause) {
        if (owner !== opening) return;
        localError.value = cause instanceof Error ? cause.message : 'The folder could not be created.';
    } finally { if (owner === opening) saving.value = false; }
}
watch(open, value => {
    opening++;
    if (!value) return;
    saving.value = false;
    search.value = '';
    destination.value = '';
    createdFolder.value = undefined;
    folderName.value = '';
    localError.value = '';
    adding.value = false;
}, { flush: 'sync' });
onBeforeUnmount(() => { opening++; });
</script>

<template>
    <AppModal v-model:open="open" @after:leave="afterLeave" :title="'Move within ' + label">
        <UInput v-model="search" aria-label="Find destination folder" placeholder="Find a folder" class="w-full" size="workspace" />
        <fieldset class="mt-3 max-h-64 overflow-y-auto">
            <legend class="sr-only">Destination</legend>
            <label class="flex min-h-11 cursor-pointer items-center gap-2 rounded-md px-2 hover:bg-elevated">
                <input v-model="destination" :name="radioGroup" type="radio" value="" class="accent-(--ui-primary)">
                {{ label }} root
            </label>
            <label v-for="folder in results" :key="folder.id" class="flex min-h-11 items-center gap-2 rounded-md px-2 hover:bg-elevated">
                <input v-model="destination" :name="radioGroup" :disabled="folder.disabled" type="radio" :value="folder.id" class="accent-(--ui-primary)">
                <span class="min-w-0 break-words" :class="{ 'text-muted': folder.disabled }">
                    {{ folder.path }}<span v-if="folder.disabled"> (inside selection)</span>
                </span>
            </label>
        </fieldset>
        <p v-if="!canTarget" role="status" class="mt-2 text-sm text-muted">Choose a visible destination to continue.</p>
        <div v-if="createFolder" class="mt-2">
            <form v-if="adding" class="flex flex-wrap items-center gap-2" @submit.prevent="submitFolder">
                <UInput v-model="folderName" :disabled="saving" aria-label="Folder name" size="workspace" class="flex-1" />
                <UButton type="submit" size="workspace" label="Create folder" :loading="saving" :disabled="busy || saving || !canTarget || !folderName.trim()" />
                <UButton type="button" size="workspace" color="neutral" variant="ghost"
                    label="Cancel folder creation" :disabled="saving" @click="cancelFolder" />
            </form>
            <UButton v-else color="neutral" variant="ghost" :label="destinationLabel ? 'New folder in ' + destinationLabel : 'New folder'" size="workspace"
                :disabled="busy || !canTarget" @click="adding = true" />
        </div>
        <UAlert v-if="localError || error" role="alert" :description="localError || error" color="error" variant="soft" class="mt-3" />
        <template #footer>
            <UButton label="Cancel" size="workspace" color="neutral" variant="ghost" @click="open = false" />
            <UButton label="Move" size="workspace" :loading="busy" :disabled="!canMove" @click="move" />
        </template>
    </AppModal>
</template>
