import { ref } from 'vue';

/** True while an agent's chat is on its way to the pane, so ordinary chat shows no first-run card in between. */
export const agentChatOpening = ref(false);

/** An explicit pairing or unlock handoff temporarily takes priority over the welcome card. */
export const agentSetup = ref<'opening' | 'sidebar' | null>(null);
