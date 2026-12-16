import type { ComputedRef, InjectionKey } from 'vue';

export const mobileChatNavigationKey: InjectionKey<{
    home: () => void;
    search: () => void;
    plugins: () => Promise<void>;
    pluginsAvailable: ComputedRef<boolean>;
    dashboard: () => void;
    dashboardEnabled: ComputedRef<boolean>;
}> = Symbol('mobile-chat-navigation');
