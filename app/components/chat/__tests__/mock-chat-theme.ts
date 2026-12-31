import '~/components/__tests__/mock-icon-tokens';
import { vi } from 'vitest';
import { ref } from 'vue';

vi.mock('~/composables/useThemeResolver', () => ({
    useThemeOverrides: () => ref({}),
}));
