import { vi } from 'vitest';
import { ref } from 'vue';

// Import before the component. Keep tokens visible to icon-wiring assertions.
vi.mock('~/composables/useIcon', () => ({
    useIcon: (token: string) => ref(token),
}));
