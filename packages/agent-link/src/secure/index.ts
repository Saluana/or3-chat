/** Layer 2 for the web app. The connector imports the files it needs one by one. */
export { createLinkedSupport, readLinkOffers, type LinkedSupportOptions } from './support.ts';
export { createLinkedAccess, type LinkedAccessOptions } from './linked-access.ts';
export { askPasskey, canUsePasskey, nameThisDevice } from './passkey.ts';
export { isEasyPin } from './pin.ts';
