/**
 * The composer's agent-thread behaviour: memory-only drafts and attachments,
 * and sends that go to the connector and nowhere else.
 */
import { computed, onScopeDispose, reactive, ref, watch } from 'vue';
import type { LargeTextBlock, UploadedImage } from '~/components/chat/chat-input/types';
import type { SendResult } from '~/utils/chat/types';
import type { AgentTurnBannerState } from '~~/shared/agents/types';
import { clipboardDraft, textBlock, makePreviewUrl, releaseAttachment } from '~/components/chat/chat-input/attachment-preview';
import { agentCommandWarning } from '~~/shared/agents/commands';
import { supportsAgentSettings } from '~~/shared/agents/readiness';
import { permissionReply } from '~~/shared/agents/replies';
import { joinDrafts } from './useAgentSession';
import { useAgentThreadIsolation } from './useAgentThreadIsolation';
import { useLinkedDevice } from './linked/useLinkedDevice';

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
    /** Whether the owner can see this permission request. If not, it is brought into view. */
    showRequest?: (approvalId: string) => boolean;
    /** After a message comes back, the next thing the owner does is type. */
    focus?: () => void;
}

const EMPTY = (): AgentComposerDraft => ({ text: '', attachments: [], largeTexts: [] });
const isTextFile = (file: File) => file.type.startsWith('text/') || /\.(txt|md|csv|json|log)$/i.test(file.name);

/** Browsers leave some of these without a type. */
const TEXT_TYPES: Record<string, string> = { md: 'text/markdown', csv: 'text/csv', json: 'application/json' };
const textType = (file: File) => TEXT_TYPES[file.name.split('.').pop()!.toLowerCase()] ?? 'text/plain';

function attachmentKind(mime: string): UploadedImage['kind'] | null {
    if (mime.startsWith('image/')) return 'image';
    if (mime.startsWith('audio/')) return 'audio';
    if (mime.startsWith('video/')) return 'video';
    return mime === 'application/pdf' ? 'pdf' : null;
}

export function useAgentComposer(options: AgentComposerOptions) {
    const isolation = useAgentThreadIsolation(options.threadId);
    const { session } = isolation;
    const linked = useLinkedDevice();
    let disposed = false;
    onScopeDispose(() => { disposed = true; }, true);
    const sending = ref(false);
    // Several drops can be reading at once. Leaving the thread abandons its reads,
    // even if the same composer returns before a file finishes.
    const pendingFiles = ref(0);
    const readingFiles = computed(() => pendingFiles.value > 0);
    let fileScope = 0;
    function discardReads() {
        fileScope++;
        pendingFiles.value = 0;
    }
    watch(() => isolation.thread.value?.id, discardReads, { flush: 'sync' });
    onScopeDispose(discardReads, true);
    const checking = ref(false);
    const sendError = ref('');
    const pendingCommand = ref<{ name: string; description: string; shortcut?: boolean } | null>(null);
    watch([() => isolation.isAgent.value ? options.read().text : '', options.threadId,
        () => isolation.binding.value?.bindingGeneration], () => {
        pendingCommand.value = null;
    }, { flush: 'sync' });

    const permissions = computed(() => isolation.approvals.value.filter(a => a.kind === 'approval'));
    const { replyable } = isolation;
    /** Requests already on screen when the owner began to type. */
    let noticed: string[] = [];
    const notice = () => { noticed = permissions.value.map(a => a.approvalId); };
    watch([options.threadId, () => isolation.isAgent.value && !!options.read().text.trim()], notice,
        { flush: 'sync', immediate: true });

    const fileTypes = computed(() => {
        const rules = isolation.binding.value?.capabilities.attachments;
        const media = rules?.supported
            ? rules.allowedMimeTypes?.filter(type => type.startsWith('image/') || type === 'application/pdf') : [];
        return [...(media ?? []), '.txt', '.md', '.csv', '.json', '.log'].join(',');
    });
    /** A channel agent opens text files itself. Others get them as part of the message. */
    const takesTextFile = (type: string) => {
        const { protocol, capabilities } = isolation.binding.value ?? {};
        return protocol === 'channel' && !!capabilities?.attachments.supported &&
            !!capabilities.attachments.allowedMimeTypes?.includes(type);
    };
    const commands = computed(() => supportsAgentSettings(isolation.binding.value) && !pendingCommand.value && !blocked.value
        ? session.state.modelCatalogs[options.threadId() ?? '']?.commands : undefined);
    const showStop = computed(() => isolation.working.value && isolation.binding.value?.capabilities.cancellation === true);
    const queue = computed(() => session.state.queue[options.threadId() ?? ''] ?? []);

    const unsupported = computed(() => {
        if (!isolation.isAgent.value) return null;
        const { attachments } = options.read();
        const check = isolation.checkAttachments(attachments.map((a) => a.file));
        if (check.ok) return null;
        const target = attachments[check.blockedIndex]!;
        const name = target.file.name;
        const duplicate = attachments.some((a, i) => i !== check.blockedIndex && a.file.name === name);
        const removeLabel = attachments.length === 1 ? undefined
            : duplicate || name.length > 22 ? `Remove file ${check.blockedIndex + 1}` : `Remove ${name}`;
        return { target, removeLabel, message: check.message };
    });
    const modelBusy = computed(() => !!session.state.modelBusy[options.threadId() ?? '']);
    /** A busy agent can still take a message: into the running reply, or after it. */
    const reachable = computed(() => isolation.readiness.value.ready || isolation.readiness.value.reason === 'busy');
    const blocked = computed(() => !reachable.value || !!unsupported.value || sending.value || readingFiles.value || modelBusy.value);
    const banner = computed<AgentTurnBannerState | null>(() => {
        if (!isolation.isAgent.value) return null;
        const state = isolation.banner.value;
        if (state?.kind === 'uncertain') return { ...state, checking: checking.value };
        if (unsupported.value) {
            const { message, removeLabel } = unsupported.value;
            return { kind: 'unsupported_attachment', message, removeLabel };
        }
        if (state) return state;
        return sendError.value ? { kind: 'send_failed', message: sendError.value } : null;
    });
    // The message it was about has changed, so it no longer applies.
    let refused = '';
    watch(() => sendError.value && options.read().text.trim(), text => {
        if (text !== refused) sendError.value = '';
    });
    watch(options.threadId, () => {
        sendError.value = '';
        checking.value = false;
    });
    // Disconnect, logout or a workspace switch empties the composer too.
    watch(isolation.thread, (thread, previous) => {
        if (thread || !previous || previous.id !== options.threadId()) return;
        // Locked for reading: the chat leaves the screen, and what was being written waits for the unlock.
        if (session.state.readingLocked) return save(previous.id);
        options.read().attachments.forEach(releaseAttachment);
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

    // Keep the existing in-memory draft current even before leaving the pane.
    // Lists show it, so they learn at once that one began or ended, but not of every key.
    let saving: ReturnType<typeof setTimeout> | undefined;
    onScopeDispose(() => clearTimeout(saving));
    watch(() => {
        const thread = isolation.thread.value;
        if (!thread) return;
        const { text, attachments, largeTexts } = options.read();
        return [thread.id, text, attachments.length, largeTexts.length];
    }, () => {
        clearTimeout(saving);
        const id = isolation.thread.value?.id;
        if (!id) return;
        const { text, attachments, largeTexts } = options.read();
        if (!!session.draft(id) !== !!(text || attachments.length || largeTexts.length)) save(id);
        else saving = setTimeout(() => { if (isolation.thread.value?.id === id) save(id); }, 400);
    }, { flush: 'post' });

    function load(threadId: string) {
        options.write((session.draft(threadId) as AgentComposerDraft | undefined) ?? EMPTY());
    }

    // The owner may have come back to this chat before its message did.
    watch(session.returnedDraft, returned => {
        if (returned && returned.threadId === options.threadId())
            join(returned.draft as AgentComposerDraft, returned.first);
    }, { flush: 'sync' });

    /** Never replaces what is already written. */
    function join(draft: AgentComposerDraft, first: boolean) {
        options.write(first ? joinDrafts(draft, options.read()) : joinDrafts(options.read(), draft));
    }
    function giveBack(threadId: string, draft: AgentComposerDraft, first: boolean) {
        const here = !disposed && options.threadId() === threadId;
        if (here) join(draft, first);
        else session.returnDraft(threadId, draft, first);
        return here;
    }

    function attach(file: File) {
        const kind = attachmentKind(file.type) ?? (isTextFile(file) ? 'text' : null);
        return kind && reactive<UploadedImage>({
            file, url: makePreviewUrl(file), name: file.name, status: 'ready', mime: file.type, kind,
        });
    }

    /** Held in memory only; never stored in workspace files. */
    async function addFiles(files: File[]) {
        const threadId = options.threadId();
        const thread = isolation.thread.value;
        if (!thread || disposed) return;
        const scope = fileScope;
        const current = () => scope === fileScope && options.threadId() === threadId && isolation.thread.value?.id === thread.id;
        for (const chosen of files) {
            let file = chosen;
            const text = !attachmentKind(file.type);
            let block: LargeTextBlock | undefined;
            if (text && !isTextFile(file)) {
                options.notify('Attachment not accepted', `${file.name} isn’t a supported file type.`);
                continue;
            }
            if (text && takesTextFile(textType(file))) {
                file = new File([file], file.name, { type: textType(file) });
            } else if (text) {
                if (!file.size || file.size > 256 * 1024) {
                    options.notify('Choose a smaller, nonempty text file', 'The combined message can contain up to 64,000 characters.');
                    continue;
                }
                pendingFiles.value++;
                try {
                    const content = await file.text();
                    if (!current()) return;
                    if (!content.trim() || content.length > 64_000) {
                        options.notify('Choose a nonempty file with up to 64,000 characters.');
                        continue;
                    }
                    block = textBlock(`[${file.name}]\n${content}`);
                    block.preview = file.name;
                } catch {
                    if (!current()) return;
                    options.notify('Couldn’t read the file', file.name);
                    continue;
                } finally {
                    if (scope === fileScope) pendingFiles.value--;
                }
            }
            if (!current()) return;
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
            options.write({ ...draft, attachments: [...draft.attachments, attach(file)!] });
        }
    }

    function handlePaste(event: ClipboardEvent) {
        const { items, block } = clipboardDraft(event, options.largePasteWords);
        const files = items.flatMap(item => item.file ?? []);
        if (files.length) {
            event.preventDefault();
            void addFiles(files);
            return;
        }
        if (block) {
            event.preventDefault();
            event.stopPropagation();
            const draft = options.read();
            options.write({ ...draft, largeTexts: [...draft.largeTexts, block] });
        }
    }

    function removeUnsupported() {
        const check = unsupported.value;
        if (!check) return;
        const draft = options.read();
        const index = draft.attachments.indexOf(check.target);
        if (index < 0) return;
        const attachments = draft.attachments.slice();
        attachments.splice(index, 1);
        const file = check.target.file;
        releaseAttachment(check.target);
        options.write({ ...draft, attachments });
        const scope = fileScope;
        const epoch = session.scopeEpoch;
        let undone = false;
        return () => {
            if (undone || disposed || scope !== fileScope || session.scopeEpoch !== epoch || session.state.readingLocked) return;
            const current = options.read();
            if (current.attachments.length + current.largeTexts.length >= options.maxFiles) {
                options.notify('Remove another attachment first.');
                return;
            }
            const restored = attach(file);
            if (!restored) return;
            undone = true;
            const files = current.attachments.slice();
            files.splice(index, 0, restored);
            options.write({ ...current, attachments: files });
        };
    }

    function reviewRetry() {
        if (isolation.binding.value?.protocol !== 'acp' || !commands.value?.some(c => c.name === 'retry')) return;
        const draft = options.read();
        if (draft.text || draft.attachments.length || draft.largeTexts.length) return;
        const description = agentCommandWarning('retry', false);
        if (!description) return;
        options.write({ ...EMPTY(), text: '/retry' });
        pendingCommand.value = { name: 'retry', description, shortcut: true };
    }

    function cancelCommand() {
        const draft = options.read();
        if (pendingCommand.value?.shortcut && draft.text === '/retry') {
            options.write({ ...draft, text: '' });
        }
        pendingCommand.value = null;
    }

    /** Answers the open permission request here, like its buttons do. The agent never receives the words. */
    async function answerPermission(threadId: string, answer: 'allow_once' | 'deny') {
        const request = replyable.value;
        const option = request?.options.find(o => o.kind === answer);
        // Typed words count only where the buttons would. They stay in the box.
        const elsewhere = linked?.answerElsewhere({ kind: 'approval' });
        if (elsewhere) {
            options.notify(elsewhere);
            return;
        }
        if (!request || !option) {
            options.notify('Use the buttons for this one', 'A typed reply could mean more than one thing.');
            return;
        }
        const isNew = !noticed.includes(request.approvalId);
        if (options.showRequest?.(request.approvalId) === false || isNew) {
            notice();
            options.notify(isNew ? 'This request just arrived' : 'This request was out of view', 'Check it, then send your reply again.');
            return;
        }
        if (session.state.deciding[request.approvalId]) return;
        const draft = options.read();
        options.write(EMPTY());
        session.setDraft(threadId, null);
        const result = await session.decide(request.approvalId, option.id);
        if (result.ok) return;
        giveBack(threadId, draft, true);
        // The card shows its own error while it is open.
        if (result.error && !session.state.decisionErrors[request.approvalId]) options.notify(result.error);
    }

    /** A command to look at before it goes: it may repeat work, undo something or clear the agent's memory. */
    function riskyCommand() {
        if (!supportsAgentSettings(isolation.binding.value)) return undefined;
        const [word, args] = options.read().text.trim().split(/\s+/, 2);
        const name = word?.startsWith('/') ? word.slice(1).toLowerCase() : '';
        const description = agentCommandWarning(name, !!args, isolation.binding.value?.protocol === 'channel');
        return description ? { name, description } : undefined;
    }

    async function send(confirmCommand = false, steer = false): Promise<SendResult> {
        if (readingFiles.value) return { status: 'rejected', reason: 'busy' };
        const answering = options.threadId();
        if (answering && permissions.value.length && !sending.value) {
            const { text, attachments, largeTexts } = options.read();
            const answer = !attachments.length && !largeTexts.length && permissionReply(text);
            if (answer) {
                await answerPermission(answering, answer);
                // Nothing was sent as a message.
                return { status: 'rejected', reason: 'filtered' };
            }
        }
        const command = riskyCommand();
        if (command && (!confirmCommand || pendingCommand.value?.name !== command.name)) {
            pendingCommand.value = command;
            return { status: 'rejected', reason: 'filtered' };
        }
        pendingCommand.value = null;
        const threadId = options.threadId();
        if (!threadId || sending.value || modelBusy.value) return { status: 'rejected', reason: 'busy' };
        const draft = options.read();
        if (!draft.text.trim() && !draft.attachments.length && !draft.largeTexts.length) {
            return { status: 'rejected', reason: 'filtered' };
        }
        if (!reachable.value) return { status: 'rejected', reason: 'unavailable', error: isolation.readiness.value.message };
        if (unsupported.value) {
            return { status: 'rejected', reason: 'unsupported_input', error: unsupported.value.message };
        }
        const submitted = { ...draft, attachments: draft.attachments.slice(), largeTexts: draft.largeTexts.slice() };
        sending.value = true;
        sendError.value = '';
        options.write(EMPTY());
        session.setDraft(threadId, null);
        const message = {
            text: [submitted.text, ...submitted.largeTexts.map((b) => b.text)].filter((t) => t.trim()).join('\n\n'),
            files: submitted.attachments.map((a) => a.file),
        };
        const result = await (isolation.working.value
            ? session.sendWhileWorking(threadId, { ...message, draft: submitted, steer })
            : session.sendMessage(threadId, { ...message, draft: submitted }));
        sending.value = false;
        const requestId = result.requestId ?? 'agent-send';
        if (result.outcome === 'rejected') {
            if (giveBack(threadId, submitted, true)) {
                refused = submitted.text.trim();
                sendError.value = result.error ?? 'Your message wasn’t sent.';
            }
            return { status: 'rejected', reason: 'unavailable', error: result.error };
        }
        // The session keeps the previews, so the message can still be edited.
        if (result.outcome === 'queued') return { status: 'accepted', requestId };
        submitted.attachments.forEach(releaseAttachment);
        // Unknown outcome: the transcript offers Check result. Nothing is resent.
        if (result.outcome !== 'accepted') return { status: 'detached', requestId, reason: 'detached' };
        return { status: 'accepted', requestId };
    }

    /** "Send when it's back": the message leaves the box and waits in this tab. */
    function sendWhenBack() {
        if (readingFiles.value) return;
        const threadId = options.threadId();
        const draft = options.read();
        if (!threadId || unsupported.value || (!draft.text.trim() && !draft.attachments.length && !draft.largeTexts.length)) return;
        // It would go by itself, with nobody there to say yes.
        const command = riskyCommand();
        if (command) {
            options.notify(`/${command.name} can’t wait here`, 'It needs a yes from you. Send it once your agent is back.');
            return;
        }
        const submitted = { ...draft, attachments: draft.attachments.slice(), largeTexts: draft.largeTexts.slice() };
        const held = session.holdMessage(threadId, {
            text: [submitted.text, ...submitted.largeTexts.map((b) => b.text)].filter((t) => t.trim()).join('\n\n'),
            files: submitted.attachments.map((a) => a.file),
            draft: submitted,
        });
        if (!held) return;
        sendError.value = '';
        options.write(EMPTY());
        session.setDraft(threadId, null);
    }

    async function takeQueued(id: string) {
        const threadId = options.threadId();
        const result = threadId && (await session.takeQueued(threadId, id));
        if (!result) return;
        if (!result.ok) {
            if (result.error) options.notify(result.error);
            return;
        }
        const draft = (result.draft as AgentComposerDraft | undefined) ?? {
            ...EMPTY(), text: result.text, attachments: result.files.flatMap(file => attach(file) ?? []),
        };
        return { threadId, draft, restore: result.restore };
    }

    /** Puts a queued message back in the composer, after anything already written there. */
    async function editQueued(id: string) {
        const taken = await takeQueued(id);
        if (taken && giveBack(taken.threadId, taken.draft, false)) options.focus?.();
    }

    /** Returns a way to get the message back. */
    async function removeQueued(id: string) {
        const taken = await takeQueued(id);
        if (!taken) return;
        const { threadId, draft } = taken;
        draft.attachments.forEach(releaseAttachment);
        return async () => {
            if (taken.restore && await taken.restore()) return;
            const attachments = draft.attachments.flatMap(({ file }) => attach(file) ?? []);
            if (giveBack(threadId, { ...draft, attachments }, false)) options.focus?.();
        };
    }

    async function sendQueued(id: string) {
        const threadId = options.threadId();
        const result = threadId && (await session.sendQueued(threadId, id));
        if (result && !result.ok && result.error) options.notify(result.error);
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

    async function reconnect() {
        const id = isolation.binding.value?.id;
        if (!id) return;
        const result = await session.reconnect(id);
        if (!result.ok && result.error) options.notify('Still offline', result.error);
    }

    return {
        ...isolation,
        commands, pendingCommand, reviewRetry, cancelCommand, fileTypes, showStop, queue, reachable, editQueued,
        sendQueued, removeQueued, replyable, sendWhenBack,
        /** Something is written and not yet sent. */
        hasDraft: computed(() => {
            const { text, attachments, largeTexts } = options.read();
            return !!(text.trim() || attachments.length || largeTexts.length);
        }),
        banner,
        blocked,
        sending,
        readingFiles,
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
        signIn: async () => {
            const card = isolation.binding.value && session.cardFor(isolation.binding.value);
            if (!card) return reconnect();
            const result = await session.signIn(card);
            if (!result.ok && result.error) options.notify('Not signed in', result.error);
        },
        reconnect,
        cancel: () => {
            const id = options.threadId();
            return id ? session.cancelTurn(id) : Promise.resolve({ ok: false as const, error: '' });
        },
        retry: () => (session.state.status === 'ready' ? session.refresh() : session.connect()),
    };
}
