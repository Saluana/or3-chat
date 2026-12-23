/**
 * The composer's agent-thread behaviour: memory-only drafts and attachments,
 * and sends that go to the connector and nowhere else.
 */
import { computed, reactive, ref, watch } from 'vue';
import type { LargeTextBlock, UploadedImage } from '~/components/chat/chat-input/types';
import type { SendResult } from '~/utils/chat/types';
import type { AgentTurnBannerState } from '~~/shared/agents/types';
import { useAgentThreadIsolation } from './useAgentThreadIsolation';

export interface AgentComposerDraft {
    text: string;
    attachments: UploadedImage[];
    largeTexts: LargeTextBlock[];
}

export interface AgentComposerOptions {
    threadId: () => string | undefined;
    read: () => AgentComposerDraft;
    write: (draft: AgentComposerDraft) => void;
    maxFiles: number;
    largePasteWords: number;
    notify: (title: string, description?: string) => void;
}

const EMPTY = (): AgentComposerDraft => ({ text: '', attachments: [], largeTexts: [] });
const isTextFile = (file: File) => file.type.startsWith('text/') || /\.(txt|md|csv|json|log)$/i.test(file.name);

function attachmentKind(mime: string): UploadedImage['kind'] | null {
    if (mime.startsWith('image/')) return 'image';
    if (mime.startsWith('audio/')) return 'audio';
    if (mime.startsWith('video/')) return 'video';
    return mime === 'application/pdf' ? 'pdf' : null;
}

function release(attachments: UploadedImage[]) {
    for (const file of attachments) if (file.url.startsWith('blob:')) URL.revokeObjectURL(file.url);
}

function textBlock(text: string): LargeTextBlock {
    const words = text.trim().split(/\s+/).filter(Boolean);
    return {
        id: Math.random().toString(36).slice(2, 9),
        text,
        wordCount: words.length,
        preview: words.slice(0, 12).join(' ') + (words.length > 12 ? '…' : ''),
        previewFull: text.slice(0, 800).trim(),
    };
}

export function useAgentComposer(options: AgentComposerOptions) {
    const isolation = useAgentThreadIsolation(options.threadId);
    const { session } = isolation;
    const sending = ref(false);
    const checking = ref(false);
    const sendError = ref('');

    const unsupported = computed(() => {
        if (!isolation.isAgent.value) return null;
        const { attachments } = options.read();
        const check = isolation.checkAttachments(attachments.map((a) => a.file));
        return check.ok ? null : check;
    });
    const modelBusy = computed(() => !!session.state.modelBusy[options.threadId() ?? '']);
    const blocked = computed(() => !isolation.readiness.value.ready || !!unsupported.value || sending.value || modelBusy.value);
    const banner = computed<AgentTurnBannerState | null>(() => {
        if (!isolation.isAgent.value) return null;
        const state = isolation.banner.value;
        if (state?.kind === 'uncertain') return { ...state, checking: checking.value };
        if (unsupported.value) return { kind: 'unsupported_attachment', message: unsupported.value.message };
        if (state) return state;
        return sendError.value ? { kind: 'send_failed', message: sendError.value } : null;
    });
    watch(options.threadId, () => {
        sendError.value = '';
        checking.value = false;
    });
    // Disconnect, logout or a workspace switch empties the composer too.
    watch(isolation.thread, (thread, previous) => {
        if (thread || !previous || previous.id !== options.threadId()) return;
        release(options.read().attachments);
        options.write(EMPTY());
        sendError.value = '';
    });

    function save(threadId: string) {
        const draft = options.read();
        session.setDraft(threadId, {
            text: draft.text,
            attachments: draft.attachments.slice(),
            largeTexts: draft.largeTexts.slice(),
        });
    }

    function load(threadId: string) {
        options.write((session.draft(threadId) as AgentComposerDraft | undefined) ?? EMPTY());
    }

    /** Held in memory only; never stored in workspace files. */
    async function addFiles(files: File[]) {
        const threadId = options.threadId();
        const thread = isolation.thread.value;
        if (!thread) return;
        for (const file of files) {
            const kind = attachmentKind(file.type);
            let block: LargeTextBlock | undefined;
            if (!kind) {
                if (!isTextFile(file)) {
                    options.notify('Attachment not accepted', `${file.name} isn’t a supported file type.`);
                    continue;
                }
                if (!file.size || file.size > 256 * 1024) {
                    options.notify('Choose a smaller, nonempty text file', 'The combined message can contain up to 64,000 characters.');
                    continue;
                }
                try {
                    const content = await file.text();
                    if (!content.trim() || content.length > 64_000) {
                        options.notify('Choose a nonempty file with up to 64,000 characters.');
                        continue;
                    }
                    block = textBlock(`[${file.name}]\n${content}`);
                    block.preview = file.name;
                } catch {
                    options.notify('Couldn’t read the file', file.name);
                    continue;
                }
            }
            if (options.threadId() !== threadId || isolation.thread.value?.id !== thread.id) return;
            const draft = options.read();
            if (draft.attachments.length + draft.largeTexts.length >= options.maxFiles) {
                options.notify('Attachment limit reached', `Maximum ${options.maxFiles} files per message.`);
                return;
            }
            if (block) {
                options.write({ ...draft, largeTexts: [...draft.largeTexts, block] });
                continue;
            }
            if (!file.size) {
                options.notify('This file is empty', file.name);
                continue;
            }
            const attachment = reactive<UploadedImage>({
                file,
                url: URL.createObjectURL(file),
                name: file.name,
                status: 'ready',
                mime: file.type,
                kind: kind!,
            });
            options.write({ ...draft, attachments: [...draft.attachments, attachment] });
        }
    }

    function handlePaste(event: ClipboardEvent) {
        const data = event.clipboardData;
        if (!data) return;
        const text = data.getData('text/plain');
        const files = Array.from(data.items)
            .filter((item) => item.kind === 'file')
            .flatMap((item) => item.getAsFile() ?? []);
        if (files.length && (!text || text.trim() === files[0]?.name)) {
            event.preventDefault();
            void addFiles(files);
            return;
        }
        if (text && text.trim().split(/\s+/).length >= options.largePasteWords) {
            event.preventDefault();
            event.stopPropagation();
            const draft = options.read();
            options.write({ ...draft, largeTexts: [...draft.largeTexts, textBlock(text)] });
        }
    }

    function removeUnsupported() {
        const check = unsupported.value;
        if (!check) return;
        const draft = options.read();
        const removed = draft.attachments.filter((a) => check.blockedNames.includes(a.file.name));
        release(removed);
        options.write({ ...draft, attachments: draft.attachments.filter((a) => !removed.includes(a)) });
    }

    async function send(): Promise<SendResult> {
        const threadId = options.threadId();
        if (!threadId || sending.value || modelBusy.value) return { status: 'rejected', reason: 'busy' };
        const draft = options.read();
        if (!draft.text.trim() && !draft.attachments.length && !draft.largeTexts.length) {
            return { status: 'rejected', reason: 'filtered' };
        }
        const readiness = isolation.readiness.value;
        if (!readiness.ready) return { status: 'rejected', reason: 'unavailable', error: readiness.message };
        if (unsupported.value) {
            return { status: 'rejected', reason: 'unsupported_input', error: unsupported.value.message };
        }
        const submitted = { ...draft, attachments: draft.attachments.slice(), largeTexts: draft.largeTexts.slice() };
        sending.value = true;
        sendError.value = '';
        options.write(EMPTY());
        session.setDraft(threadId, null);
        const result = await session.sendMessage(threadId, {
            text: [submitted.text, ...submitted.largeTexts.map((b) => b.text)].filter((t) => t.trim()).join('\n\n'),
            files: submitted.attachments.map((a) => a.file),
        });
        sending.value = false;
        const requestId = result.requestId ?? 'agent-send';
        if (result.outcome === 'rejected') {
            const stillHere = options.threadId() === threadId;
            const now = stillHere ? options.read() : undefined;
            // Put the draft back unless something new was written meanwhile.
            if (now && !now.text && !now.attachments.length && !now.largeTexts.length) options.write(submitted);
            else if (!stillHere) session.setDraft(threadId, submitted);
            if (stillHere) sendError.value = result.error ?? 'Your message wasn’t sent.';
            return { status: 'rejected', reason: 'unavailable', error: result.error };
        }
        release(submitted.attachments);
        // Unknown outcome: the transcript offers Check result. Nothing is resent.
        if (result.outcome !== 'accepted') return { status: 'detached', requestId, reason: 'detached' };
        return { status: 'accepted', requestId };
    }

    async function settle(run: (threadId: string) => ReturnType<typeof session.checkResult>, title: string) {
        const threadId = options.threadId();
        if (!threadId || checking.value) return;
        checking.value = true;
        const result = await run(threadId);
        if (options.threadId() !== threadId) return;
        checking.value = false;
        if (!result.ok && result.error) options.notify(title, result.error);
    }

    return {
        ...isolation,
        banner,
        blocked,
        sending,
        sendError,
        unsupported,
        save,
        load,
        send,
        addFiles,
        handlePaste,
        removeUnsupported,
        checkResult: () => settle(session.checkResult, 'Still not confirmed'),
        acknowledge: () => settle(session.acknowledgeTurn, 'Couldn’t continue yet'),
        reconnect: async () => {
            const id = isolation.binding.value?.id;
            if (!id) return;
            const result = await session.reconnect(id);
            if (!result.ok && result.error) options.notify('Still offline', result.error);
        },
        cancel: () => {
            const id = options.threadId();
            return id ? session.cancelTurn(id) : Promise.resolve({ ok: false as const, error: '' });
        },
        retry: () => (session.state.status === 'ready' ? session.refresh() : session.connect()),
    };
}
