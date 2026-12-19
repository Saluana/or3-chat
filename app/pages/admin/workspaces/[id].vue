<template>
    <div v-if="showSkeleton" class="or3-loading-delay space-y-4">
            <div class="h-32 bg-[var(--md-surface-container-highest)] rounded-[var(--md-border-radius)] animate-pulse" />
            <div class="h-64 bg-[var(--md-surface-container-highest)] rounded-[var(--md-border-radius)] animate-pulse" />
        </div>

        <UAlert
            v-else-if="error"
            color="error"
            title="Failed to load workspace"
            :description="error.message"
        />

        <div v-else-if="workspace" class="space-y-6">
            <!-- Header -->
            <div class="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                <div class="min-w-0">
                    <div class="flex flex-wrap items-center gap-3">
                        <h1 class="min-w-0 break-words text-2xl font-semibold">{{ workspace.name }}</h1>
                        <UBadge v-if="workspace.deleted" color="error" variant="soft">Deleted</UBadge>
                    </div>
                    <p v-if="workspace.description" class="text-sm opacity-70 mt-1">
                        {{ workspace.description }}
                    </p>
                </div>
                
                <div class="flex flex-wrap gap-2">
                    <UButton :to="`/admin/plugins?scope=workspace&workspaceId=${encodeURIComponent(workspace.id)}`" size="sm" variant="soft">Manage plugins</UButton>
                    <UButton
                        v-if="!workspace.deleted"
                        @click="handleSoftDelete"
                        color="error"
                        variant="soft"
                        icon="i-heroicons-trash"
                        :loading="isDeleting"
                    >
                        Delete workspace
                    </UButton>
                    <UButton
                        v-else
                        @click="changeVisibility(false)"
                        color="success"
                        variant="soft"
                        icon="i-heroicons-arrow-uturn-left"
                        :loading="isRestoring"
                    >
                        Restore
                    </UButton>
                </div>
            </div>

            <section v-if="workspace.pluginProvisioningRepairs?.length" class="min-w-0 rounded-[var(--md-sys-shape-corner-medium,12px)] border border-amber-500 p-4" aria-label="Plugin setup at workspace creation">
                <h2 class="font-medium">Plugin setup needs attention</h2>
                <p class="mt-1 text-sm">These results were recorded when this workspace was created. Open the rollout to check its current result.</p>
                <ul class="mt-3 space-y-2">
                    <li v-for="(repair, index) in workspace.pluginProvisioningRepairs" :key="index" class="min-w-0 break-words text-sm">
                        {{ repair.message }}
                        <NuxtLink v-if="repair.pluginId && repair.operationId" class="ml-2 text-[var(--md-primary)] underline" :to="{ path: '/admin/plugins', query: { plugin: repair.pluginId, rollout: repair.operationId } }">Open rollout</NuxtLink>
                        <NuxtLink v-else class="ml-2 text-[var(--md-primary)] underline" to="/admin/plugins">Review plugins</NuxtLink>
                    </li>
                </ul>
            </section>

            <!-- Info Card -->
            <div class="p-6 rounded-[var(--md-sys-shape-corner-medium,12px)] border border-[var(--md-outline-variant)] bg-[var(--md-surface)]">
                <h2 class="text-lg font-medium mb-4">Workspace Information</h2>
                <div class="grid grid-cols-1 gap-4 text-sm sm:grid-cols-2">
                    <div class="min-w-0">
                        <div class="opacity-50">ID</div>
                        <div class="break-all font-mono">{{ workspace.id }}</div>
                    </div>
                    <div>
                        <div class="opacity-50">Owner</div>
                        <div class="break-all">{{ workspace.ownerEmail || workspace.ownerUserId || 'Unknown' }}</div>
                    </div>
                    <div>
                        <div class="opacity-50">Created</div>
                        <div>{{ formatDate(workspace.createdAt, true) }}</div>
                    </div>
                    <div>
                        <div class="opacity-50">Members</div>
                        <div>{{ workspace.memberCount }}</div>
                    </div>
                    <div v-if="workspace.deleted">
                        <div class="opacity-50">Deleted</div>
                        <div>{{ formatDate(workspace.deletedAt!, true) }}</div>
                    </div>
                </div>
            </div>

            <div class="flex flex-col gap-4 p-6 rounded-[var(--md-sys-shape-corner-medium,12px)] border border-[var(--md-outline-variant)] bg-[var(--md-surface)] sm:flex-row sm:items-center sm:justify-between">
                <div>
                    <h2 class="text-lg font-medium">Guest access</h2>
                    <p class="text-sm opacity-70">
                        Let people without an account open items shared with guests. This does not make the whole workspace public.
                    </p>
                    <p class="mt-1 text-sm opacity-70">
                        Members can access this workspace through their accounts. Guest access is separate from membership.
                    </p>
                </div>
                <USwitch
                    :model-value="workspace.guestAccessEnabled"
                    :disabled="isUpdatingGuestAccess || workspace.deleted"
                    :loading="isUpdatingGuestAccess"
                    :aria-label="workspace.guestAccessEnabled ? 'Disable guest access' : 'Enable guest access'"
                    @update:model-value="setGuestAccess"
                />
            </div>

            <section
                v-if="workspace.templateSharing !== undefined"
                class="flex flex-col gap-4 p-6 rounded-[var(--md-sys-shape-corner-medium,12px)] border border-[var(--md-outline-variant)] bg-[var(--md-surface)] sm:flex-row sm:items-center sm:justify-between"
            >
                <div>
                    <h2 class="text-lg font-medium">Template sharing</h2>
                    <p class="text-sm opacity-70">
                        Let the owner publish this workspace as a public template link. Turning this off takes any published link offline.
                    </p>
                </div>
                <USwitch
                    :model-value="workspace.templateSharing"
                    aria-label="Allow workspace template sharing"
                    :disabled="updatingSharing || workspace.deleted"
                    :loading="updatingSharing"
                    @update:model-value="setTemplateSharing"
                />
            </section>

            <ChatLimitsSettings v-if="!workspace.deleted" :workspace-id="workspace.id" />
            <WorkspaceModelsSettings v-if="!workspace.deleted" :workspace-id="workspace.id" />
            <FileCacheSettings v-if="!workspace.deleted" :workspace-id="workspace.id" />

            <!-- Members Card -->
            <div class="p-6 rounded-[var(--md-sys-shape-corner-medium,12px)] border border-[var(--md-outline-variant)] bg-[var(--md-surface)]">
                <div class="flex flex-col gap-3 mb-4">
                    <div>
                        <h2 class="text-lg font-medium">Members</h2>
                        <p class="text-sm opacity-70">Viewers can read. Editors can make changes. Owners manage the workspace and its members.</p>
                        <p class="mt-1 text-sm opacity-70">Add an account by email or user ID, or use Team invitations below to share an invite link.</p>
                    </div>
                    <div class="flex flex-col gap-2 sm:flex-row">
                        <UInput
                            v-model="newMemberIdentifier"
                            aria-label="Member email or user ID"
                            placeholder="Email or user ID"
                            class="min-w-0 flex-1"
                            :disabled="workspace.deleted || isAddingMember"
                        />
                        <USelect
                            v-model="newMemberRole"
                            aria-label="New member role"
                            :items="memberRoleItems"
                            class="sm:w-32"
                            :disabled="workspace.deleted || isAddingMember"
                        />
                        <UButton
                            :loading="isAddingMember"
                            :disabled="workspace.deleted || !newMemberIdentifier.trim()"
                            @click="addMember"
                        >
                            Add member
                        </UButton>
                    </div>
                </div>

                <div v-if="(workspace.members?.length ?? 0) > 0" class="space-y-2">
                    <div
                        v-for="member in workspace.members"
                        :key="member.userId"
                        class="flex flex-col gap-3 p-3 rounded-[var(--md-border-radius)] bg-[var(--md-surface-container-low)] sm:flex-row sm:items-center sm:justify-between"
                    >
                        <div class="min-w-0 flex items-center gap-3">
                            <div class="w-8 h-8 rounded-full bg-[var(--md-primary-container)] flex items-center justify-center">
                                <span class="text-xs font-medium text-[var(--md-on-primary-container)]">
                                    {{ (member.email || member.userId).substring(0, 2).toUpperCase() }}
                                </span>
                            </div>
                            <div class="min-w-0">
                                <div class="break-all font-medium">{{ member.email || member.userId }}</div>
                                <div class="text-xs opacity-50">{{ member.role.charAt(0).toUpperCase() + member.role.slice(1) }}</div>
                            </div>
                        </div>
                        <div class="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
                            <USelect
                                :model-value="member.role"
                                :items="memberRoleItems"
                                :aria-label="`Role for ${member.email || member.userId}`"
                                class="min-w-32 flex-1 sm:flex-none"
                                :disabled="workspace.deleted || memberActionUserId === member.userId || (member.role === 'owner' && ownerCount === 1)"
                                @update:model-value="updateMemberRole(member, $event)"
                            />
                            <UButton
                                color="error"
                                variant="soft"
                                :loading="memberActionUserId === member.userId"
                                :disabled="workspace.deleted || (member.role === 'owner' && ownerCount === 1)"
                                @click="removeMember(member)"
                            >
                                Remove
                            </UButton>
                        </div>
                    </div>
                </div>

                <p class="mt-3 text-sm opacity-70">At least one owner must stay in this workspace. Add another owner before changing or removing the last one.</p>

                <div v-if="!workspace.members?.length" class="text-center py-8 text-sm opacity-50">
                    No members found
                </div>
            </div>

            <section class="p-4 sm:p-6 rounded-[var(--md-sys-shape-corner-medium,12px)] border border-[var(--md-outline-variant)] bg-[var(--md-surface)]" aria-label="Team invitations">
                <div class="flex flex-wrap items-start justify-between gap-3 mb-4">
                    <div class="min-w-0">
                        <h2 class="text-lg font-medium">Team invitations</h2>
                        <p class="text-sm opacity-70">Give someone access to {{ workspace.name }}. They will join this workspace.</p>
                        <p class="mt-1 text-sm opacity-70">If invite email is enabled, OR3 will try to send the link. You can also share it privately.</p>
                        <NuxtLink to="/admin/registration?tab=invitations" class="mt-2 inline-block text-sm text-[var(--md-primary)] underline">Create a new account with a private workspace instead</NuxtLink>
                    </div>
                    <UButton size="sm" variant="soft" color="neutral" :loading="isLoadingInvites" @click="loadInvites">Refresh</UButton>
                </div>
                <form class="grid grid-cols-1 md:grid-cols-4 gap-3 mb-4 items-end" @submit.prevent="createInvite">
                    <UFormField label="Recipient email" name="team-invite-email" class="md:col-span-2">
                        <UInput v-model="inviteEmail" aria-label="Recipient email" placeholder="person@example.com" type="email" required class="w-full" :disabled="workspace.deleted || isCreatingInvite" />
                    </UFormField>
                    <UFormField label="Role" name="team-invite-role">
                        <USelect v-model="inviteRole" aria-label="Invitation role" :items="inviteRoleItems" class="w-full" :disabled="workspace.deleted || isCreatingInvite" />
                    </UFormField>
                    <UFormField label="Expires after" name="team-invite-expiry">
                        <USelect v-model="inviteTtlHours" aria-label="Invitation expires after" :items="expiryOptions" class="w-full" :disabled="workspace.deleted || isCreatingInvite" />
                    </UFormField>
                    <UButton type="submit" class="justify-center md:col-span-4 md:justify-self-start" :loading="isCreatingInvite" :disabled="workspace.deleted || isLoadingInvites || !inviteEmail.trim()">Create invite</UButton>
                </form>
                <p v-if="isLoadingInvites && !invitesLoaded" role="status" class="or3-loading-delay text-sm opacity-70 py-4">Loading invitations…</p>
                <p v-else-if="inviteLoadError" role="alert" class="text-sm text-[var(--md-error)] py-4">{{ inviteLoadError }}</p>
                <p v-else-if="invitesLoaded && !invites.length" class="text-sm opacity-70 py-4">No team invitations yet.</p>
                <ul v-if="invites.length" class="space-y-3">
                    <li v-for="invite in invites" :key="invite.id" class="p-4 rounded-[var(--md-border-radius)] bg-[var(--md-surface-container-low)] space-y-3">
                        <div class="flex flex-wrap items-start justify-between gap-3">
                            <div class="min-w-0 space-y-1">
                                <div class="font-medium break-all">{{ invite.email }}</div>
                                <div class="flex flex-wrap items-center gap-2 text-sm">
                                    <span>{{ invite.role.charAt(0).toUpperCase() + invite.role.slice(1) }}</span>
                                    <UBadge :color="invite.status === 'pending' ? 'info' : invite.status === 'accepted' ? 'success' : 'neutral'" variant="soft">{{ invite.status === 'revoked' ? 'Cancelled' : invite.status.charAt(0).toUpperCase() + invite.status.slice(1) }}</UBadge>
                                </div>
                                <p v-if="invite.status === 'pending' || invite.status === 'expired'" class="text-sm opacity-70">{{ invite.status === 'expired' ? 'Expired' : 'Expires' }} {{ formatDate(invite.expiresAt * 1000, true) }}</p>
                            </div>
                            <UButton v-if="invite.status === 'pending'" size="sm" color="error" variant="soft" :disabled="workspace.deleted || isLoadingInvites" @click="revokeInvite(invite.id)">Cancel invite</UButton>
                        </div>
                        <div v-if="invite.inviteUrl && invite.status === 'pending'" class="space-y-2">
                            <p class="text-sm opacity-70">Copy this link now. It cannot be retrieved after you leave this page.</p>
                            <div class="flex flex-col sm:flex-row gap-2">
                                <UInput :model-value="absoluteInviteUrl(invite.inviteUrl)" :aria-label="`Invitation link for ${invite.email}`" readonly class="min-w-0 flex-1" />
                                <UButton color="neutral" variant="soft" class="justify-center" @click="copyInviteUrl(invite.inviteUrl)">Copy link</UButton>
                            </div>
                        </div>
                    </li>
                </ul>
            </section>

            <div class="flex gap-2">
                <UButton to="/admin/workspaces" variant="soft" color="neutral" icon="i-heroicons-arrow-left">
                    Back to Workspaces
                </UButton>
            </div>
        </div>
</template>

<script setup lang="ts">
import type { Ref } from 'vue';
import { formatDate } from '~/utils/date';
import FileCacheSettings from '~/components/admin/FileCacheSettings.vue';
import WorkspaceModelsSettings from '~/components/admin/WorkspaceModelsSettings.vue';
import ChatLimitsSettings from '~/components/admin/ChatLimitsSettings.vue';
import { ADMIN_HEADERS } from '~/composables/admin/useAdminExtensions';
import type { WorkspaceSummary, WorkspaceMemberInfo } from '~/types/global';

interface Workspace extends WorkspaceSummary {
    members?: WorkspaceMemberInfo[];
    guestAccessEnabled: boolean;
    templateSharing?: boolean;
    pluginProvisioningRepairs?: Array<{ pluginId: string | null; operationId: string | null; message: string }>;
}

definePageMeta({
    layout: 'admin',
    middleware: ['admin-auth'],
});

const route = useRoute();
const toast = useToast();
const { getMessage } = useApiError();
const { confirm } = useConfirmDialog();
const workspaceId = computed(() => String(route.params.id ?? ''));

const isDeleting = ref(false);
const isRestoring = ref(false);
const isLoadingInvites = ref(false);
const isCreatingInvite = ref(false);
const isAddingMember = ref(false);
const updatingSharing = ref(false);
const isUpdatingGuestAccess = ref(false);
const memberActionUserId = ref<string | null>(null);
const newMemberIdentifier = ref('');
const newMemberRole = ref<'owner' | 'editor' | 'viewer'>('viewer');
const inviteEmail = ref('');
const inviteRole = ref<'owner' | 'editor' | 'viewer'>('viewer');
const inviteTtlHours = ref(72);
const expiryOptions = [{ label: '1 day', value: 24 }, { label: '3 days', value: 72 }, { label: '7 days', value: 168 }, { label: '30 days', value: 720 }];
const invitesLoaded = ref(false);
const inviteLoadError = ref('');
const inviteRoleItems = [
    { label: 'Viewer', value: 'viewer' },
    { label: 'Editor', value: 'editor' },
    { label: 'Owner', value: 'owner' },
];
const memberRoleItems = [
    { label: 'Owner', value: 'owner' },
    { label: 'Editor', value: 'editor' },
    { label: 'Viewer', value: 'viewer' },
];
const invites = ref<Array<{ id: string; email: string; role: 'owner' | 'editor' | 'viewer'; status: 'pending' | 'accepted' | 'revoked' | 'expired'; expiresAt: number; inviteUrl?: string }>>([]);

const workspace = ref<Workspace | null>(null);
const ownerCount = computed(() => workspace.value?.members?.filter(member => member.role === 'owner').length ?? 0);
const error = ref<Error | null>(null);

let scopeRevision = 0;
let workspaceRequest = 0;
let inviteRequest = 0;
async function refreshWorkspace() {
    const request = ++workspaceRequest;
    error.value = null;
    try {
        const result = await $fetch<Workspace, `/api/admin/workspaces/${string}`>(
            `/api/admin/workspaces/${workspaceId.value}`,
            {
                credentials: 'include',
                query: { workspaceId: workspaceId.value },
            }
        );
        if (request === workspaceRequest) workspace.value = result;
    } catch (err: unknown) {
        if (request !== workspaceRequest) return;
        workspace.value = null;
        error.value =
            new Error(getMessage(err, 'Unable to load workspace'));
    }
}

const showSkeleton = computed(() =>
    !workspace.value && !error.value
);

const adminPost = { method: 'POST', credentials: 'include', headers: ADMIN_HEADERS } as const;

function reportChangeError(action: string, error: unknown, fallback = action) {
    toast.add({ title: `Failed to ${action}`, description: getMessage(error, `Unable to ${fallback}`), color: 'error' });
}

async function runChange(busy: Ref<boolean>, action: string, apply: () => Promise<void>) {
    busy.value = true;
    try {
        await apply();
    } catch (error) {
        reportChangeError(action, error);
    } finally {
        busy.value = false;
    }
}

async function changeVisibility(deleting: boolean) {
    const busy = deleting ? isDeleting : isRestoring;
    await runChange(busy, deleting ? 'delete workspace' : 'restore workspace', async () => {
        const action = deleting ? 'soft-delete' : 'restore';
        await $fetch<void, `/api/admin/workspaces/${string}/${string}`>(`/api/admin/workspaces/${workspaceId.value}/${action}`, adminPost);
        toast.add({ title: deleting ? 'Workspace deleted' : 'Workspace restored', color: 'success' });
        await refreshWorkspace();
    });
}

async function handleSoftDelete() {
    // Issue 26: Use accessible ConfirmDialog instead of native confirm()
    const scope = scopeRevision;
    const confirmed = await confirm({
        title: 'Delete workspace?',
        message: `Delete ${workspace.value?.name || 'this workspace'}? Members will lose access. You can restore it later by choosing Include deleted on the Workspaces page.`,
        confirmText: 'Delete workspace',
        danger: true,
    });
    
    if (confirmed && scope === scopeRevision) await changeVisibility(true);
}

async function addMember() {
    const identifier = newMemberIdentifier.value.trim();
    if (!identifier || isAddingMember.value || workspace.value?.deleted) return;
    await runChange(isAddingMember, 'add member', async () => {
        await $fetch<void, '/api/admin/workspace/members/upsert'>('/api/admin/workspace/members/upsert', {
            ...adminPost,
            body: {
                workspaceId: workspaceId.value,
                emailOrProviderId: identifier,
                role: newMemberRole.value,
            },
        });
        newMemberIdentifier.value = '';
        toast.add({ title: 'Member added', color: 'success' });
        await refreshWorkspace();
    });
}

async function setTemplateSharing(enabled: boolean) {
    await runChange(updatingSharing, 'update template sharing', async () => {
        await $fetch<void, `/api/admin/workspaces/${string}/template-sharing`>(`/api/admin/workspaces/${workspaceId.value}/template-sharing`, {...adminPost, body:{enabled}});
        await refreshWorkspace();
    });
}

async function setGuestAccess(enabled: boolean) {
    await runChange(isUpdatingGuestAccess, 'update guest access', async () => {
        await $fetch<void, '/api/admin/workspace/guest-access/set'>('/api/admin/workspace/guest-access/set', {
            ...adminPost,
            body: {
                workspaceId: workspaceId.value,
                enabled,
            },
        });
        if (workspace.value) {
            workspace.value.guestAccessEnabled = enabled;
        }
        toast.add({
            title: enabled ? 'Guest access enabled' : 'Guest access disabled',
            description: `${workspace.value?.name || 'Workspace'} was updated.`,
            color: 'success',
        });
    });
}

async function updateMemberRole(member: WorkspaceMemberInfo, role: unknown) {
    if (
        role !== 'owner' &&
        role !== 'editor' &&
        role !== 'viewer'
    ) {
        return;
    }
    if (role === member.role || memberActionUserId.value) return;

    if (member.role === 'owner' && role !== 'owner') {
        const scope = scopeRevision;
        const confirmed = await confirm({
            title: 'Change owner role?',
            message: `Change ${member.email || member.userId} from owner to ${role}? At least one owner must remain.`,
            confirmText: 'Change role',
            danger: true,
        });
        if (!confirmed || scope !== scopeRevision) return;
    }

    memberActionUserId.value = member.userId;
    try {
        await $fetch<void, '/api/admin/workspace/members/set-role'>('/api/admin/workspace/members/set-role', {
            ...adminPost,
            body: {
                workspaceId: workspaceId.value,
                userId: member.userId,
                role,
            },
        });
        toast.add({ title: 'Member role updated', color: 'success' });
        await refreshWorkspace();
    } catch (err: unknown) {
        reportChangeError('update role', err, 'update member role');
        await refreshWorkspace();
    } finally {
        memberActionUserId.value = null;
    }
}

async function removeMember(member: WorkspaceMemberInfo) {
    if (memberActionUserId.value) return;
    const label = member.email || member.userId;
    const scope = scopeRevision;
    const confirmed = await confirm({
        title: 'Remove member?',
        message: `Remove ${label} from ${workspace.value?.name || 'this workspace'}? They will lose member access immediately. If guest access is on, they may still open items shared with guests.`,
        confirmText: 'Remove member',
        danger: true,
    });
    if (!confirmed || scope !== scopeRevision) return;

    memberActionUserId.value = member.userId;
    try {
        await $fetch<void, '/api/admin/workspace/members/remove'>('/api/admin/workspace/members/remove', {
            ...adminPost,
            body: {
                workspaceId: workspaceId.value,
                userId: member.userId,
            },
        });
        toast.add({ title: 'Member removed', color: 'success' });
        await refreshWorkspace();
    } catch (err: unknown) {
        reportChangeError('remove member', err);
    } finally {
        memberActionUserId.value = null;
    }
}

async function loadInvites() {
    const request = ++inviteRequest;
    isLoadingInvites.value = true;
    inviteLoadError.value = '';
    try {
        const response = await $fetch<{
            invites: Array<{ id: string; email: string; role: 'owner' | 'editor' | 'viewer'; status: 'pending' | 'accepted' | 'revoked' | 'expired'; expiresAt: number }>;
            unavailable?: boolean;
            message?: string;
        }, '/api/admin/workspace/invites/list'>(
            '/api/admin/workspace/invites/list',
            {
                credentials: 'include',
                query: { workspaceId: workspaceId.value },
            }
        );
        if (request !== inviteRequest) return;
        invites.value = response.invites ?? [];

        if (response.unavailable) {
            inviteLoadError.value = 'Team invitations are not available on this installation. Ask your administrator to check invitation setup.';
        }
    } catch {
        if (request !== inviteRequest) return;
        inviteLoadError.value = 'Could not load invitations. Select Refresh to try again.';
    } finally {
        if (request === inviteRequest) {
            isLoadingInvites.value = false;
            invitesLoaded.value = true;
        }
    }
}

async function createInvite() {
    if (!inviteEmail.value.trim() || isLoadingInvites.value || isCreatingInvite.value || workspace.value?.deleted) return;
    const scope = scopeRevision;
    const confirmed = await confirm({
        title: `Invite to ${workspace.value?.name || 'workspace'}?`,
        message: `Create an invitation for ${inviteEmail.value.trim()} to join ${workspace.value?.name || 'this workspace'} as ${inviteRole.value}? Email may be sent immediately.`,
        confirmText: 'Create invite',
    });
    if (!confirmed || scope !== scopeRevision) return;

    await runChange(isCreatingInvite, 'create invite', async () => {
        const response = await $fetch<{ invite: { id: string; email: string; role: 'owner' | 'editor' | 'viewer'; expiresAt: number; inviteUrl: string; }; }, '/api/admin/workspace/invites/create'>(
            '/api/admin/workspace/invites/create',
            {
                ...adminPost,
                body: {
                    email: inviteEmail.value.trim(),
                    role: inviteRole.value,
                    expiresInSeconds: Math.max(1, inviteTtlHours.value) * 60 * 60,
                    workspaceId: workspaceId.value,
                },
            }
        );

        if (scope !== scopeRevision) return;
        inviteRequest++;
        isLoadingInvites.value = false;
        invites.value.unshift({
            id: response.invite.id,
            email: response.invite.email,
            role: response.invite.role,
            status: 'pending',
            expiresAt: response.invite.expiresAt,
            inviteUrl: response.invite.inviteUrl,
        });
        inviteEmail.value = '';

        toast.add({
            title: 'Invite created',
            description: 'If needed, copy the link and share it privately.',
            color: 'success',
        });
    });
}

async function revokeInvite(inviteId: string) {
    const invite = invites.value.find((item) => item.id === inviteId);
    const scope = scopeRevision;
    const confirmed = await confirm({
        title: 'Cancel invitation?',
        message: `Cancel the invitation for ${invite?.email || 'this person'} to ${workspace.value?.name || 'this workspace'}? The link will stop working.`,
        confirmText: 'Cancel invitation',
        danger: true,
    });
    if (!confirmed || scope !== scopeRevision) return;

    try {
        await $fetch<void, '/api/admin/workspace/invites/revoke'>('/api/admin/workspace/invites/revoke', {
            ...adminPost,
            body: { inviteId, workspaceId: workspaceId.value },
        });
        if (scope !== scopeRevision) return;
        inviteRequest++;
        isLoadingInvites.value = false;
        invites.value = invites.value.map((invite) =>
            invite.id === inviteId
                ? { ...invite, status: 'revoked' }
                : invite
        );
        toast.add({ title: 'Invitation cancelled', color: 'success' });
    } catch (err: unknown) {
        reportChangeError('revoke invite', err);
    }
}

/** The API returns a path; the person receiving the invite needs a full link. */
function absoluteInviteUrl(url: string): string {
    try {
        return new URL(url, window.location.origin).toString();
    } catch {
        return url;
    }
}

async function copyInviteUrl(url: string) {
    try {
        await navigator.clipboard.writeText(absoluteInviteUrl(url));
        toast.add({ title: 'Link copied', description: 'Send it to the invited email address.', color: 'success' });
    } catch {
        toast.add({ title: 'Could not copy link', description: 'Select the link above and copy it manually.', color: 'warning' });
    }
}

watch(
    workspaceId,
    () => {
        scopeRevision++;
        workspace.value = null;
        invites.value = [];
        invitesLoaded.value = false;
        newMemberIdentifier.value = inviteEmail.value = '';
        newMemberRole.value = inviteRole.value = 'viewer';
        inviteTtlHours.value = 72;
        if (typeof window !== 'undefined') {
            void refreshWorkspace();
            void loadInvites();
        }
    },
    { immediate: true, flush: 'sync' }
);
onBeforeUnmount(() => {
    scopeRevision++;
    workspaceRequest++;
    inviteRequest++;
});
</script>
