import type { PluginContribution } from '@or3/plugin-sdk';
import { readMediaContribution } from '~~/shared/or-media/contribution';
import { registerMediaPlugin } from './runtime';

// Host owns the provider, scheduler and result card. A package cannot supply
// a URL, override the timeout or label arbitrary work as safe to parallelize.
export function trustedToolRegistrar(required: readonly string[], grants: readonly string[]) {
    return (contribution: PluginContribution, live: () => void) =>
        registerMediaPlugin(readMediaContribution(contribution, required, grant => grants.includes(grant)), live);
}
