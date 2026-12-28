/**
 * Whether this OR3 app should show Agents at all.
 *
 * Both switches default off. Turning either off closes the session at once, and
 * turning it back on starts clean: nothing queued is replayed.
 */
import { computed, effectScope, ref, watch } from 'vue';
import { useRuntimeConfig } from '#imports';
import { createAgentAccessTracker, evaluateExperimentalAgentsAccess, type AgentAccessInputs } from '~~/shared/agents/policy';
import type { ExperimentalAgentsPolicy } from '~~/shared/agents/types';
import { useAiSettings } from '~/composables/chat/useAiSettings';
import { agentClientKind, isHostClient } from './agentTransport';
import { linkedNeedsRelay, useLinkedConnection } from './linkedTransport';
import { useAgentSession } from './useAgentSession';

const policy = ref<ExperimentalAgentsPolicy | null>(null);
const policyAvailable = ref(false);
/** The first answer about this instance, or the failure to get one, has arrived. */
const policyAsked = ref(false);
let request: Promise<void> | null = null;
let watching = false;

function isStaticBuild(): boolean {
    try {
        return useRuntimeConfig().public.ssrAuthEnabled !== true;
    } catch {
        return true;
    }
}

/** An unavailable policy blocks hosted access without simulating a revocation. */
export function refreshAgentPolicy(): Promise<void> {
    if (isStaticBuild() || typeof $fetch !== 'function') return Promise.resolve();
    return (request ??= (async () => {
        try {
            const next = await $fetch<ExperimentalAgentsPolicy>('/api/agents/policy', { cache: 'no-store' });
            const previous = policy.value;
            policy.value = next;
            policyAvailable.value = true;
            // A disable and re-enable between two reads still ends old work.
            if (!isHostClient() && previous?.instanceEnabled && next.instanceEnabled &&
                previous.policyGeneration !== next.policyGeneration) {
                useAgentSession().disconnect('disabled');
            }
        } catch {
            policyAvailable.value = false;
        } finally {
            policyAsked.value = true;
            request = null;
        }
    })());
}

/** The same without asking again. */
export const lastRelayUrl = () => policy.value?.relayUrl;
/** Where linked devices meet, as the server last said it. It may have moved, so the next try knows. */
export async function agentRelayUrl(): Promise<string | undefined> {
    const answer = refreshAgentPolicy();
    if (!policy.value) await answer;
    return policy.value?.relayUrl;
}

export function useAgentAccess() {
    const ai = useAiSettings();
    const userEnabled = computed(() => ai.settings.value.experimentalAgents === true);
    const staticBuild = isStaticBuild();
    const trustedClient = isHostClient();
    const inputs = computed<AgentAccessInputs>(() => ({
        instanceEnabled: policy.value?.instanceEnabled === true,
        userEnabled: userEnabled.value,
        hostRemoteEnabled: useAgentSession().state.host?.hostRemoteEnabled === true,
        isStaticBuild: staticBuild,
    }));
    const access = computed(() => evaluateExperimentalAgentsAccess({
        ...inputs.value, instanceEnabled: (policyAvailable.value || lastAnswerCounts()) && inputs.value.instanceEnabled,
    }));
    /** A linked device talks to the computer itself, so it carries on while the OR3 server can't be reached. */
    const lastAnswerCounts = () => agentClientKind() === 'linked' && !!useLinkedConnection()?.state.saved;

    /** Nothing about other computers is shown on a site that has no relay to meet them on, unless this browser is already linked. */
    const reachable = computed(() => agentClientKind() !== 'linked' || !linkedNeedsRelay() || !!policy.value?.relayUrl || lastAnswerCounts());

    if (!watching && typeof window !== 'undefined') {
        watching = true;
        const tracker = createAgentAccessTracker();
        // Detached so it outlives whichever component asked first.
        effectScope(true).run(() => {
            watch(inputs, (next) => {
                // On the agents' own computer only the personal switch counts.
                const change = tracker.update(trustedClient ? { ...next, instanceEnabled: false } : next);
                if (change.disconnect === 'all') useAgentSession().disconnect('disabled');
            }, { immediate: true, flush: 'sync' });
        });
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') void refreshAgentPolicy();
        });
        void refreshAgentPolicy();
    }

    return {
        access,
        userEnabled,
        instanceEnabled: computed(() => policyAvailable.value && inputs.value.instanceEnabled),
        /** The instance answered and Agents is off there. */
        instanceOff: computed(() => !staticBuild && policyAvailable.value && policy.value !== null && !policy.value.instanceEnabled),
        /** It is on, but this site can't reach anyone's computer. */
        noRelay: computed(() => policyAvailable.value && policy.value?.instanceEnabled === true && !reachable.value),
        /** Still finding out whether this person has Agents. */
        undecided: computed(() => ai.loadState.value === 'pending' ||
            (userEnabled.value && !trustedClient && !staticBuild && !policyAsked.value)),
        isStaticBuild: staticBuild,
        /** This page is on the computer running the agents. */
        trustedClient,
        clientKind: agentClientKind(),
        /** There, only the personal opt-in counts. Everywhere else both do. */
        visible: computed(() => (trustedClient ? access.value.localPreviewAllowed : access.value.featureEnabled && reachable.value)),
        async setUserEnabled(enabled: boolean) {
            await ai.set({ experimentalAgents: enabled });
        },
    };
}

/** Test helper: forget the cached instance answer. */
export function resetAgentPolicyCache(value: ExperimentalAgentsPolicy | null = null) {
    policy.value = value;
    policyAvailable.value = policyAsked.value = value !== null;
    request = null;
}
