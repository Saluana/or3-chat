/**
 * Names for what can go wrong between a device and the computer running the agents. Agent errors keep
 * their own names in the connector's `safeErrors`. Show `linkErrorText`, never the name.
 */
const errors = {
    // Access
    host_only: 'Do this on {host}.',
    mac_app_required: 'Open the OR3 app on {host} to do this.',
    unknown_action: 'Update OR3 on {host} to do this.',
    locked: 'Unlock to continue.',
    blocked: 'Too many wrong PINs. Choose Allow again on {host}.',
    approvals_off: 'Approving from this device is off. Turn it on, on {host}.',
    passkey_required: 'Confirm with your passkey.',
    agent_not_shared: 'This agent isn’t shared with this device.',
    signature_required: 'This couldn’t be confirmed as coming from this device. Try again.',
    // Unlocking
    wrong_pin: 'That PIN isn’t right.',
    not_confirmed: 'Not confirmed on {host}.',
    answer_request: 'Answer with the buttons on the request.',
    pin_too_easy: 'Choose a PIN that’s harder to guess.',
    passkey_failed: 'That didn’t work. Try again.',
    challenge_expired: 'That took too long. Try again.',
    setup_required: 'Set up a way to unlock this device first.',
    // Linking
    offer_expired: 'Pairing expired. Choose Link your device on {host} to start again.',
    offer_unavailable: 'No computer is ready to link. Choose Link your device on it first.',
    link_refused: 'This device wasn’t allowed.',
    code_mismatch: 'The connection couldn’t be checked. Start linking again.',
    no_relay: 'Linking other devices isn’t set up on your OR3 server.',
    // Connection
    removed: 'This device was removed. Link it again to continue.',
    remote_off: 'Linked devices are turned off on {host}.',
    host_paused: 'OR3 is paused on {host}.',
    other_server: '{host} uses another OR3 server now.',
    host_asleep: '{host} is asleep.',
    host_unreachable: 'Can’t reach {host}.',
    too_many_connections: 'OR3 is open in too many tabs on this device. Close one.',
    version_unsupported: 'Update OR3 on {host} to use this device.',
    protocol_error: 'The connection had a problem. Try again.',
    result_unknown: 'This may not have been sent. Check the result.',
    too_large: 'That’s too large to send.',
} as const;

export type LinkErrorCode = keyof typeof errors;
export const linkErrorCodes = Object.keys(errors) as LinkErrorCode[];
export const isLinkErrorCode = (value: unknown): value is LinkErrorCode =>
    typeof value === 'string' && Object.hasOwn(errors, value);
/** A computer's own name keeps its spelling at the start of a sentence. "this Mac" and "your computer" don't. */
export const linkErrorText = (code: LinkErrorCode, hostName = 'your computer') =>
    errors[code].replace('{host}', (_, at) => at ? hostName : hostName.replace(/^(?:this|your) /, words => words[0]!.toUpperCase() + words.slice(1)));

export class LinkError extends Error {
    readonly code: LinkErrorCode;
    constructor(code: LinkErrorCode, hostName?: string) {
        super(linkErrorText(code, hostName));
        this.name = 'LinkError';
        this.code = code;
    }
}
