import type { ComputedRef, InjectionKey } from 'vue';

export interface MobileNavigation {
    chat: () => void;
    search: () => void;
    plugins: () => Promise<void>;
    pluginsAvailable: ComputedRef<boolean>;
    dashboard: () => void;
    dashboardEnabled: ComputedRef<boolean>;
}

export const mobileChatNavigationKey: InjectionKey<MobileNavigation> = Symbol('mobile-chat-navigation');
