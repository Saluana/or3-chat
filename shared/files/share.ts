import { maxChatReferenceBytes } from '../chat/attachment-limits';

// Shares temporarily buffer an encrypted copy. A large model input allowance
// must not raise the maximum allocation for a public download.
export const maxSharedFileBytes = Math.min(maxChatReferenceBytes, 16 * 1024 * 1024);
