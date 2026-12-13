import { getCachedSessionContext } from '~/composables/auth/useSessionContext';
import { CLOUD_MUTATION_INTENT } from '~~/shared/sync/types';
/**
 * @module app/core/workspace/gateway-workspace-api.ts
 *
 * Purpose:
 * Gateway-based implementation of WorkspaceApi. Makes HTTP calls to SSR endpoints
 * rather than using provider SDKs directly. This keeps the client build graph clean.
 *
 * Benefits:
 * - No provider SDK imports in client code
 * - Works with any backend (Convex, SQLite, etc.)
 * - Easier to test and mock
 * - Consistent auth/authorization model
 *
 * Architecture:
 * - Client calls gateway methods
 * - Gateway makes fetch to /api/workspaces/*
 * - Server endpoints use AuthWorkspaceStore adapter
 * - Results are backend-agnostic
 */
import type {
    WorkspaceApi,
    WorkspaceSummary,
    CreateWorkspaceRequest,
    CreateWorkspaceResponse,
    UpdateWorkspaceRequest,
    RemoveWorkspaceRequest,
    SetActiveWorkspaceRequest,
} from './types';

/**
 * Purpose:
 * Gateway-based workspace API implementation using SSR endpoints.
 *
 * Implementation:
 * - Uses $fetch from Nuxt for automatic CSRF and error handling
 * - All operations go through /api/workspaces/* endpoints
 * - Server handles auth, validation, and backend dispatch
 */
export class GatewayWorkspaceApi implements WorkspaceApi {
    id = 'gateway';

    constructor(private readonly owner?: string) {}

    forAccount(owner: string) {
        return new GatewayWorkspaceApi(owner);
    }

    private account() {
        const owner = this.owner ?? getCachedSessionContext()?.user?.id;
        if (!owner) throw new Error('Workspace session changed');
        return owner;
    }

    async list(): Promise<WorkspaceSummary[]> {
        const owner = this.account();
        const response = await $fetch<{ accountId: string; workspaces: WorkspaceSummary[] }, '/api/workspaces'>(
            '/api/workspaces', { headers: { 'x-or3-account-id': owner }, cache: 'no-store' }
        );
        if (response.accountId !== owner) throw new Error('Workspace session changed');
        return response.workspaces;
    }

    async create(
        input: CreateWorkspaceRequest
    ): Promise<CreateWorkspaceResponse> {
        return await $fetch<CreateWorkspaceResponse, '/api/workspaces'>('/api/workspaces', {
            method: 'POST',
            headers: { 'x-or3-account-id': this.account(), 'Content-Type': 'application/json', 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT },
            body: input,
        });
    }

    async update(input: UpdateWorkspaceRequest): Promise<void> {
        await $fetch<void, `/api/workspaces/${string}`>(`/api/workspaces/${input.id}`, {
            method: 'PATCH',
            headers: { 'x-or3-account-id': this.account(), 'Content-Type': 'application/json', 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT },
            body: {
                name: input.name,
                description: input.description,
            },
        });
    }

    async remove(input: RemoveWorkspaceRequest): Promise<void> {
        await $fetch<void, `/api/workspaces/${string}`>(`/api/workspaces/${input.id}`, {
            method: 'DELETE',
            headers: { 'x-or3-account-id': this.account(), 'Content-Type': 'application/json', 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT },
        });
    }

    async setActive(input: SetActiveWorkspaceRequest): Promise<void> {
        await $fetch<void, '/api/workspaces/active'>('/api/workspaces/active', {
            method: 'POST',
            headers: { 'x-or3-account-id': this.account(), 'Content-Type': 'application/json', 'x-or3-cloud-intent': CLOUD_MUTATION_INTENT },
            body: { id: input.id },
        });
    }
}

/**
 * Purpose:
 * Factory function for creating gateway workspace API instances.
 *
 * @returns A new GatewayWorkspaceApi instance
 */
export function createGatewayWorkspaceApi(owner?: string): WorkspaceApi {
    return new GatewayWorkspaceApi(owner);
}
