import { accountScopes, forgetScope, verifyVaultInventory } from '../../secrets/account-catalog';
import { accountVaultInventory, embeddedInventory, getActiveSecretStore, type SecretMeta, type SecretScope, type ServerSecretStore } from '../../secrets/registry';
import { isAccountClosed } from './registry';
import type { ClosurePrincipal, ClosureScope } from './sqlite';

function proof(ok: unknown): asserts ok {
    if (!ok) throw new Error('Account credential verification pending.');
}

export function requireVaultClosureReady(): void {
    if (embeddedInventory()) return;
    const binding = accountVaultInventory();
    if (!binding) return;
    proof(getActiveSecretStore());
    verifyVaultInventory(binding);
}

function verifyEntry(entry: Partial<SecretMeta>) {
    proof(entry.name && entry.ref?.id && Number.isSafeInteger(entry.ref.revision) && entry.ref.revision > 0);
}

/** OR3 Secrets supports only exact scope metadata queries. Never resolve a
 * credential during erasure. Deleted tombstones may also occupy list pages. */
async function sweep(store: ServerSecretStore, scope: SecretScope, remove: boolean, budget: { mutations: number }) {
    let after: string | undefined;
    const context = { actorId: scope.ownerUserId };
    const seen = new Set<string>();
    do {
        proof(isAccountClosed(scope.ownerUserId));
        const page = await store.list({ scope, after, limit: 100 }, context);
        proof(Array.isArray(page.items) && page.items.length <= 100);
        for (const entry of page.items) {
            const state: unknown = entry.state;
            verifyEntry(entry);
            if (state === 'deleted') continue;
            proof(remove && state === 'available' && isAccountClosed(scope.ownerUserId) && budget.mutations-- > 0);
            const deleted = await store.delete({ scope, name: entry.name, expectedRevision: entry.ref.revision }, context);
            proof(deleted.state === 'deleted' && deleted.name === entry.name && deleted.ref.id === entry.ref.id &&
                deleted.ref.revision === entry.ref.revision + 1);
        }
        after = page.next;
        if (after !== undefined) {
            proof(typeof after === 'string' && after.length > 0 && page.items.at(-1)?.ref.id === after &&
                !seen.has(after) && seen.size < 10_000);
            seen.add(after);
        }
    } while (after !== undefined);
}

/** The principal owns each credential independently of workspace ownership.
 * Old memberships and disabled plugins are present in the protected inventory. */
export async function eraseAccountSecrets(subject: ClosurePrincipal, _scope: ClosureScope): Promise<void> {
    const ownerUserId = subject.userId;
    proof(ownerUserId && isAccountClosed(ownerUserId));
    const embedded = embeddedInventory();
    if (embedded) {
        embedded.eraseOwner(ownerUserId);
        return;
    }
    const binding = accountVaultInventory();
    if (!binding) return;
    const store = getActiveSecretStore();
    proof(store);
    const scopes = accountScopes(binding, ownerUserId);
    for (const consumerId of ['@or3.openrouter', '@or3.openai']) {
        if (!scopes.some(scope => scope.workspaceId === '@account' && scope.consumerId === consumerId))
            scopes.push({ workspaceId: '@account', consumerId });
    }
    const budget = { mutations: 100 };
    for (const row of scopes) {
        const scope = { ...row, namespace: binding.namespace, ownerUserId };
        await sweep(store, scope, true, budget);
        await sweep(store, scope, false, budget);
        proof(isAccountClosed(ownerUserId));
        forgetScope(binding, scope);
    }
    proof(accountScopes(binding, ownerUserId).length === 0);
}
