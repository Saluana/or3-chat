import { onScopeDispose, shallowReactive } from 'vue';
import { disclosureMotionDuration } from '~/utils/motion';

export function useSidebarGroupDisclosure<Group extends string>() {
    const collapsedGroups = shallowReactive(new Set<Group>());
    const groupMotion = shallowReactive(new Map<Group, 'entering' | 'leaving'>());
    const groupTimers = new Map<Group, ReturnType<typeof setTimeout>>();

    function isGroupCollapsed(group: Group) {
        return collapsedGroups.has(group) || groupMotion.get(group) === 'leaving';
    }

    function toggleGroup(group: Group) {
        const opening = isGroupCollapsed(group);
        const duration = disclosureMotionDuration();
        clearTimeout(groupTimers.get(group));
        if (opening) collapsedGroups.delete(group);
        if (!duration) {
            if (!opening) collapsedGroups.add(group);
            groupMotion.delete(group);
            groupTimers.delete(group);
            return;
        }

        groupMotion.set(group, opening ? 'entering' : 'leaving');
        groupTimers.set(group, setTimeout(() => {
            if (!opening) collapsedGroups.add(group);
            groupMotion.delete(group);
            groupTimers.delete(group);
        }, duration));
    }

    onScopeDispose(() => groupTimers.forEach(clearTimeout));

    return { collapsedGroups, groupMotion, isGroupCollapsed, toggleGroup };
}
