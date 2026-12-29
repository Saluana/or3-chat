/**
 * @module server/auth/store/types.ts
 *
 * Purpose:
 * Defines the abstract persistence layer for SSR Auth. This interface decouples
 * session resolution from specific backend technologies (e.g., Convex, SQL, etc.).
 *
 * The selected sync provider registers the canonical user/workspace store.
 * Core session resolution depends on this contract, never on a backend SDK.
 */
import type { WorkspaceRole } from '~/core/hooks/hook-types';

export type WorkspaceInviteStatus =
    | 'pending'
    | 'accepted'
    | 'revoked'
    | 'expired';

export interface WorkspaceInviteRecord {
    id: string;
    workspaceId: string;
    email: string;
    role: WorkspaceRole;
    status: WorkspaceInviteStatus;
    invitedByUserId: string;
    expiresAt: number;
    tokenHash: string;
    acceptedAt?: number | null;
    acceptedUserId?: string | null;
    revokedAt?: number | null;
    createdAt: number;
    updatedAt: number;
}

export type InviteAcceptanceFailureReason =
    | 'not_found'
    | 'expired'
    | 'revoked'
    | 'already_used'
    | 'token_mismatch'
    | 'email_mismatch';

export type InviteValidationResult =
    | { ok: true; role: WorkspaceRole }
    | { ok: false; reason: InviteAcceptanceFailureReason };

export type InviteProvisionResult =
    | {
          ok: true;
          userId: string;
          role: WorkspaceRole;
          createdUser: boolean;
          /** Newly created private default when accepting an ambient team invitation. */
          personalWorkspace?: { workspaceId: string; workspaceName: string };
      }
    | { ok: false; reason: InviteAcceptanceFailureReason };

/** Signup invites admit a new account, without joining the inviter's workspace.
 * All timestamps in this additive contract are milliseconds since the epoch. */
export interface SignupInviteSummary {
    id: string;
    email: string;
    status: WorkspaceInviteStatus;
    expires_at: number;
    created_at: number;
    created_by_admin: string;
    revoked_at?: number | null;
    accepted_at?: number | null;
    user_id?: string | null;
    workspace_id?: string | null;
}
export type SignupFailureReason = InviteAcceptanceFailureReason | 'account_exists';
export type SignupValidationResult = { ok: true } | { ok: false; reason: SignupFailureReason };
export type SignupProvisionResult =
    | { ok: true; user_id: string; workspace_id: string; workspace_name: string; created: boolean }
    | { ok: false; reason: SignupFailureReason };

/**
 * Purpose:
 * Interface for auth-related workspace and user persistence.
 *
 * Responsibilities:
 * - Map external provider identities to internal persistent IDs.
 * - Manage workspace assignments and role resolution.
 * - Abstract multi-tenant scoping logic.
 */
export interface AuthWorkspaceStore {
    // Advertise these together only when acceptance is a single backend transaction.
    createSignupInvite?(input: { id: string; email: string; token_hash: string; expires_at: number; created_by_admin: string }): Promise<{ id: string }>;
    /** Server-only proof lookup. Return pending records only; never expose this through invitation history. */
    findSignupInviteByTokenHash?(input: { token_hash: string }): Promise<Pick<SignupInviteSummary, 'id' | 'email' | 'expires_at'> | null>;
    listSignupInvites?(input: { limit: number; cursor?: string }): Promise<{ invites: SignupInviteSummary[]; next_cursor: string | null }>;
    revokeSignupInvite?(input: { id: string }): Promise<{ ok: true } | { ok: false; reason: 'not_found' | 'already_used' }>;
    validateSignupInvite?(input: { id: string; email: string; token_hash: string }): Promise<SignupValidationResult>;
    acceptSignupInviteAndProvisionUser?(input: { invite_id: string; token_hash: string; provider: string; provider_user_id: string; email: string; display_name?: string }): Promise<SignupProvisionResult>;
    /**
     * Purpose:
     * Resolves an existing internal user without provisioning a new record.
     *
     * @returns Existing internal user metadata, or null when no mapping exists.
     */
    getUser?(input: {
        provider: string;
        providerUserId: string;
    }): Promise<
        | {
              userId: string;
              email?: string;
              displayName?: string;
          }
        | null
    >;

    /**
     * Purpose:
     * Resolves an internal user ID from an external provider's identity.
     * Must be idempotent; creates a new user if one does not exist.
     *
     * @returns The internal user ID. Stores supporting createdUser report
     * whether this request inserted the identity in the atomic write.
     */
    getOrCreateUser(input: {
        provider: string;
        providerUserId: string;
        email?: string;
        displayName?: string;
    }): Promise<{ userId: string; createdUser?: boolean; firstWorkspace?: { workspaceId: string; workspaceName: string } }>;

    /**
     * Purpose:
     * Ensures every user has at least one workspace upon initial login.
     *
     * @returns The internal unique ID and name for the workspace.
     */
    getOrCreateDefaultWorkspace(
        userId: string
    ): Promise<{
        workspaceId: string;
        workspaceName: string;
        created?: boolean;
    }>;

    /**
     * Purpose:
     * Evaluates the hierarchical role of a user within a specific workspace.
     *
     * @returns The assigned `WorkspaceRole`, or `null` if the user has no access.
     */
    getWorkspaceRole(input: {
        userId: string;
        workspaceId: string;
    }): Promise<WorkspaceRole | null>;

    /**
     * Purpose:
     * Retrieves live workspace memberships. Stores may narrow the indexed lookup
     * to workspaceId. Callers still match the returned id for older providers.
     * Never serve this from a process-local cache: cached sessions are revalidated
     * with it on every request, so a stale row would outlive a revocation.
     */
    listUserWorkspaces(
        userId: string,
        workspaceId?: string
    ): Promise<
        Array<{
            id: string;
            name: string;
            description?: string | null;
            role: WorkspaceRole;
            createdAt?: number;
            isActive?: boolean;
        }>
    >;

    /**
     * Purpose:
     * Creates a new workspace and assigns the user as owner.
     */
    createWorkspace(input: {
        userId: string;
        name: string;
        description?: string | null;
    }): Promise<{ workspaceId: string }>;

    /**
     * Purpose:
     * Updates workspace metadata.
     */
    updateWorkspace(input: {
        userId: string;
        workspaceId: string;
        name: string;
        description?: string | null;
    }): Promise<void>;

    /**
     * Purpose:
     * Removes a workspace.
     */
    removeWorkspace(input: { userId: string; workspaceId: string }): Promise<void>;

    /**
     * Purpose:
     * Sets the active workspace for the current user.
     */
    setActiveWorkspace(input: {
        userId: string;
        workspaceId: string;
    }): Promise<void>;

    /**
     * Purpose:
     * Creates a workspace invite for controlled onboarding.
     */
    createInvite?(input: {
        workspaceId: string;
        email: string;
        role: WorkspaceRole;
        invitedByUserId: string;
        expiresAt: number;
        tokenHash: string;
    }): Promise<{ inviteId: string }>;

    /**
     * Purpose:
     * Lists workspace invites for admin tooling.
     */
    listInvites?(input: {
        workspaceId: string;
        status?: WorkspaceInviteStatus;
        limit?: number;
    }): Promise<WorkspaceInviteRecord[]>;

    /**
     * Purpose:
     * Revokes a pending invite.
     */
    revokeInvite?(input: {
        workspaceId: string;
        inviteId: string;
        revokedByUserId: string;
    }): Promise<void>;

    /**
     * Validates the current persisted state of an invite without mutating it.
     * Used by auth providers that must reject invalid invitations before they
     * create a provider-owned login account or session.
     */
    validateInvite?(input: {
        workspaceId: string;
        email: string;
        tokenHash: string;
    }): Promise<InviteValidationResult>;

    /**
     * Atomically validates an invitation and provisions the internal user,
     * auth-account mapping, workspace membership, active workspace, and invite
     * consumption. Implementations must not emulate this with compensating
     * deletes across separate operations.
     */
    acceptInviteAndProvisionUser?(input: {
        provider: string;
        providerUserId: string;
        email: string;
        displayName?: string;
        workspaceId: string;
        tokenHash: string;
    }): Promise<InviteProvisionResult>;

    /** Join the team atomically while a new user starts in their own private workspace.
     * Existing users keep their active selection. Older stores omit this capability. */
    acceptInviteWithPersonalWorkspace?(input: Parameters<NonNullable<AuthWorkspaceStore['acceptInviteAndProvisionUser']>>[0]): Promise<InviteProvisionResult>;

    /**
     * Purpose:
     * Consumes a matching invite when a new user registers.
     */
    consumeInvite?(input: {
        workspaceId: string;
        email: string;
        tokenHash: string;
        acceptedUserId: string;
    }): Promise<
        | { ok: true; role: WorkspaceRole }
        | { ok: false; reason: InviteAcceptanceFailureReason }
    >;
}

/**
 * @example
 * ```ts
 * class MockStore implements AuthWorkspaceStore {
 *   async getOrCreateUser({ provider, providerUserId }) {
 *     return { userId: `${provider}:${providerUserId}` };
 *   }
 *   async getOrCreateDefaultWorkspace(userId) {
 *     return { workspaceId: 'default' };
 *   }
 *   async getWorkspaceRole() {
 *     return 'owner';
 *   }
 *   async listUserWorkspaces() {
 *     return [{ id: 'default', name: 'My Workspace', role: 'owner' }];
 *   }
 * }
 * ```
 */
