/** The browser's own passkey window, and what to call this browser on the host's dialog. */
import type { ChallengePurpose, PasskeyJson } from '../contract/frames.ts';

/** Whether to offer a passkey at all. Without one the person chooses a PIN. */
export async function canUsePasskey(): Promise<boolean> {
    const { browserSupportsWebAuthn } = await import('@simplewebauthn/browser');
    return browserSupportsWebAuthn();
}

/**
 * Opens it with the options the host sent. Rejects when the person closes it or it fails.
 * Call it from a tap: Safari shows nothing otherwise.
 */
export async function askPasskey(purpose: ChallengePurpose['purpose'], options: PasskeyJson): Promise<PasskeyJson> {
    const { startAuthentication, startRegistration } = await import('@simplewebauthn/browser');
    const optionsJSON = options as never;
    return purpose === 'setup' ? { ...await startRegistration({ optionsJSON }) } : { ...await startAuthentication({ optionsJSON }) };
}

/** "Safari on iPad". Only a label for the person: anyone can claim any name, so the code is what counts. */
export function nameThisDevice({ userAgent, maxTouchPoints = 0 }: { userAgent: string; maxTouchPoints?: number } = navigator): string {
    const find = (names: [RegExp, string][]) => names.find(([pattern]) => pattern.test(userAgent))?.[1];
    const browser = find([
        [/Edg(e|A|iOS)?\//, 'Edge'], [/OPR\/|OPT\//, 'Opera'], [/SamsungBrowser/, 'Samsung Internet'],
        [/Firefox|FxiOS/, 'Firefox'], [/Chrome|CriOS/, 'Chrome'], [/Safari/, 'Safari'],
    ]) ?? 'A browser';
    // An iPad asks for desktop pages and calls itself a Mac.
    const device = find([
        [/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android.*Mobile/, 'Android phone'], [/Android/, 'Android tablet'],
        [/Macintosh/, maxTouchPoints > 1 ? 'iPad' : 'Mac'], [/Windows/, 'Windows'], [/CrOS/, 'Chromebook'], [/Linux/, 'Linux'],
    ]);
    return device ? `${browser} on ${device}` : browser;
}
