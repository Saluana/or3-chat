import { ref } from 'vue';

/** The rename or delete dialog, opened from the sidebar or chat settings. PageShell shows it. */
export const agentThreadDialog = ref<{ kind: 'rename' | 'delete'; threadId: string } | null>(null);
