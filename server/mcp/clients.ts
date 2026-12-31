// Cursor hosts Grok Bot's remote connector. Pin its observed public-client callback.
export const grokClient = 'or3-grok';
export const grokCallback = 'https://www.cursor.com/agents/mcp/oauth/callback';
export const museClient = 'or3-muse';
export const museCallback = 'https://agent.meta.ai/api/hatch/oauth/callback';

// Both v1 stores use the muse: namespace for renewable pull inboxes. Original
// Muse IDs have a base64url suffix, so a second colon unambiguously tags Grok.
export const grokPrefix = 'muse:grok:';
export const isGrok = (binding: string | null) => !!binding?.startsWith(grokPrefix);
export const isPull = (binding: string | null) => !!binding?.startsWith('muse:');
export const isMuse = (binding: string | null) => isPull(binding) && !isGrok(binding);
