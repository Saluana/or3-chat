/**
 * Words from a linked device that could pass for permission. Yes and no belong to the approval itself,
 * which checks this device's switch, a fresh passkey and a signature. Typing must not be a way around it.
 */
import { guardOutboundChannelText } from '../adapters/channel/channel-text-guard.ts';

const words = new Set(('yes yeah yea yep yup ya y ok okay k sure fine allow allowed approve approved accept accepted confirm confirmed proceed ' +
    'continue go ahead for it do that so run please of course absolutely definitely lgtm sounds looks all good thats its thanks thank you and ' +
    'just now once this time one always no nope nah n deny denied reject rejected decline refuse cancel stop dont not never mind nevermind').split(' '));

/** Nothing but a yes or a no, however it is written. */
export function soundsLikeDecision(text: string) {
    const plain = text.normalize('NFKC').toLowerCase().replace(/[\u{1F44D}\u{2705}]/gu, ' yes ').replace(/\u{1F44E}/gu, ' no ')
        .replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    return plain.length > 0 && plain.length <= 80 && plain.split(' ').every((word) => words.has(word));
}

const permissionCommand = /^\/[ \t]*(?:permissions?|mode|sandbox|yolo|trust|allowed-tools|approval-mode|add-dir|hooks|logout)(?![\w-])/i;
/** Commands that change what an agent may do. Those belong to the computer it runs on. */
export function changesPermission(text: string) {
    const plain = text.normalize('NFKC').replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim();
    const guard = guardOutboundChannelText(text);
    return permissionCommand.test(plain) || (!guard.allowed && (guard.category === 'approval' ? plain.startsWith('/') : true));
}
