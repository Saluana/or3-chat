/**
 * Reads a short typed answer to an open permission request.
 *
 * The whole message has to be the answer. Anything with more in it, such as
 * "ok but use the other folder", a question or "always", is an ordinary message.
 */
const ALLOW = 'yes|yeah|yea|yep|yup|ya|y|ok|okay|k|sure|fine|allow|allowed|approve|approved|accept|confirm|confirmed|proceed|continue|'
    + 'go|go ahead|go for it|do it|do that|do so|run it|please do|of course|absolutely|definitely|lgtm|'
    + '(?:sounds|looks|all) good|(?:thats|its) (?:ok|okay|fine|good)';
const DENY = 'no|nope|nah|n|deny|denied|reject|rejected|decline|refuse|cancel|stop|'
    + '(?:dont|do not)(?: (?:do|run|allow|approve|accept|proceed|continue))?|not now|never mind|nevermind';
const FILLER = 'please|thanks|thank you|and|just|now|once|it|this|that|this time|this one';

const pattern = (words: string) => ({
    whole: new RegExp(`^(?:(?:${words}|${FILLER}) )+$`),
    part: new RegExp(`(?:^| )(?:${words}) `),
});
const allow = pattern(ALLOW);
const deny = pattern(DENY);
const matches = (text: string, { whole, part }: ReturnType<typeof pattern>) => whole.test(text) && part.test(text);

export function permissionReply(message: string): 'allow_once' | 'deny' | null {
    if (message.length > 60) return null;
    const text = message.trim().toLowerCase()
        .replace(/^\/(?=(?:approve|allow|deny)\b)/, '')
        .replace(/👍[\u{1F3FB}-\u{1F3FF}]?|✅/gu, ' yes ')
        .replace(/👎[\u{1F3FB}-\u{1F3FF}]?/gu, ' no ')
        .replace(/['’]/g, '')
        .replace(/[\s.,!;:-]+/g, ' ')
        .trim() + ' ';
    if (matches(text, allow)) return 'allow_once';
    return matches(text, deny) ? 'deny' : null;
}
