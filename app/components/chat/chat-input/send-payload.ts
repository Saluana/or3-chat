import type { RegisterSendResult } from '~/utils/chat/types';
import type { LossyRequestPreview } from '~/utils/chat/lossy-request';
import type { OpenRouterModelVariant } from '~~/shared/openrouter/model-variants';
import type { ImageSettings, LargeTextBlock, UploadedImage } from './types';

/**
 * The core composer supplies both attachment fields for older theme listeners.
 * A theme may supply just one. An explicit empty attachments list wins.
 */
export interface ChatInputSendPayload {
    text: string;
    editorDoc?: Record<string, unknown>;
    attachments?: UploadedImage[];
    /** @deprecated Use attachments for all media types. */
    images?: UploadedImage[];
    largeTexts: LargeTextBlock[];
    model: string;
    settings: ImageSettings;
    modelVariant: OpenRouterModelVariant;
    thinkingEnabled: boolean;
    reasoningEffort?: string | null;
    registerResult: RegisterSendResult;
    inspectLossyRequest?: boolean;
    lossyConfirmation?: LossyRequestPreview;
}
