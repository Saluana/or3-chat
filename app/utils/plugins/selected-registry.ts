import { createRegistry, type RegistryItem } from '~/composables/_registry';
import { getContributionSurfaceKernel } from '~/composables/plugins/contribution-surface-kernel';
import { getContributionSurfaceSelection } from '~/composables/plugins/contribution-surface-selection';
import type { PluginContributionSurfaceId } from '~~/shared/plugins/contribution-surfaces';

/** Resolve the active implementation at each call, including after early imports or HMR. */
export function createSelectedRegistry<T extends RegistryItem>(
    surface: PluginContributionSurfaceId,
    legacyKey: string,
) {
    const legacy = createRegistry<T>(legacyKey);
    const kernel = getContributionSurfaceKernel<T>(surface, {
        getId: (item) => item.id,
        normalize: (item) => Object.freeze({ ...item }),
        compare: (a, b) => (a.order ?? 200) - (b.order ?? 200) || a.id.localeCompare(b.id),
    });
    const selected = () => getContributionSurfaceSelection().isSelected(surface);

    return {
        register(item: T) {
            return selected() ? kernel.registry.registerLegacy({ value: item }) : legacy.register(item);
        },
        unregister(id: string) {
            if (selected()) kernel.registry.unregisterLegacy(id);
            else legacy.unregister(id);
        },
        useItems() {
            return selected() ? kernel.items : legacy.useItems();
        },
        listIds() {
            return selected() ? [...kernel.registry.listLegacyIds()] : legacy.listIds();
        },
    };
}
