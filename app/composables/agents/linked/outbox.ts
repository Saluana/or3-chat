import { browserStore, type BrowserDeviceStore } from '../../../../packages/agent-link/src/secure/device-store';

/** The original request key survives reloads. Only the tab that claimed it may attempt delivery. */
export interface HeldMessage {
    id: string;
    threadId: string;
    bindingId: string;
    hostGeneration: number;
    bindingGeneration: number;
    createdAt: number;
    text: string;
    attachments: { name: string; mimeType: string; dataBase64: string }[];
}

/**
 * Lives and dies with the saved link. A different workspace cannot see the content,
 * and a replacement link cannot inherit it. No transcript, approval or unsent draft
 * is kept here. As with the device keys, the signed-in site has to be trusted.
 */
export function linkedOutbox(deviceId: string, scope: string, store: BrowserDeviceStore = browserStore()) {
    const context = new TextEncoder().encode(JSON.stringify(['or3-held-v1', deviceId, scope]));
    const slot = crypto.subtle.digest('SHA-256', context).then(hash =>
        Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join(''));
    const algorithm = (iv: Uint8Array<ArrayBuffer>) => ({ name: 'AES-GCM', iv, additionalData: context });

    return {
        deviceId, scope,
        async save(message: HeldMessage, wanted: () => boolean) {
            const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
            const iv = crypto.getRandomValues(new Uint8Array(12));
            const bytes = await crypto.subtle.encrypt(algorithm(iv), key, new TextEncoder().encode(JSON.stringify(message)));
            return store.updateHeld(deviceId, await slot, current =>
                !current && wanted() && { id: message.id, key, iv, bytes });
        },
        async read() {
            const linked = await store.get('link');
            if (linked?.link.deviceId !== deviceId) return;
            const saved = linked.outbox?.[await slot];
            if (!saved) return;
            const bytes = await crypto.subtle.decrypt(algorithm(saved.iv), saved.key, saved.bytes);
            const message = JSON.parse(new TextDecoder().decode(bytes)) as HeldMessage;
            if (message.id === saved.id) return { message, attemptedAt: saved.attemptedAt };
        },
        async claim(id: string, wanted: () => boolean) {
            return store.updateHeld(deviceId, await slot, current =>
                current?.id === id && !current.attemptedAt && wanted() && { ...current, attemptedAt: Date.now() });
        },
        async remove(id: string, attempted = false, wanted = () => true) {
            return store.updateHeld(deviceId, await slot, current =>
                current?.id === id && !!current.attemptedAt === attempted && wanted() ? null : false);
        },
    };
}
export type LinkedOutbox = ReturnType<typeof linkedOutbox>;
