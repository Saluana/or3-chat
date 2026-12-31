# Build provider messages

`buildOpenRouterMessages` translates OR3 chat content into provider messages. It hydrates attachments, applies image-history policies, and preserves tool-call metadata. It does not choose a model, decide output modalities, authenticate, or send a request.

The semantic message and content-part types are owned by `shared/ai/types.ts`
and retain their existing `~/utils/chat/types` imports. This builder deliberately
returns OpenRouter-shaped messages: existing chat hooks and recovery records
continue to receive their established format.

This is a browser-side host utility. Local file hydration reads a blob from IndexedDB and tries FileReader, then encodes the same blob through `Blob.arrayBuffer()` if the first read fails. Picker-selected raster images up to 10 MiB that are retained locally are copied into an independent blob before hashing and saving, so hydration does not depend on the picker retaining a temporary file. Reselecting the same image can replace a previously saved picker-backed copy without making a duplicate. Portable plugins should use [SDK model calls](/documentation/plugins/plugin-sdk).

## Build a text request payload

```ts
import {
  buildOpenRouterMessages,
  AttachmentHydrationError,
  type ORMessage,
} from '~/core/auth/openrouter-build';
import type { ChatMessage } from '~/utils/chat/types';

export async function prepareMessages(history: ChatMessage[]): Promise<ORMessage[]> {
  try {
    return await buildOpenRouterMessages(history, {
      imageInclusionPolicy: 'recent-user',
      recentWindow: 12,
      maxImageInputs: 4,
      dedupeImages: true,
    });
  } catch (error) {
    if (error instanceof AttachmentHydrationError) {
      // Show this safe message in the existing request error UI.
      throw new Error(error.message);
    }
    throw error;
  }
}
```

Use the existing chat request flow to send the result. A direct fetch example would omit the host's credential routing, authorization, limits, and error handling.

## Input and output

Input messages have a role of `user`, `assistant`, `system`, or `tool`, and string content or internal content parts. Text parts become provider text; internal image parts become `image_url`; internal file parts become `file` with `filename` and `file_data`. The result is `ORMessage[]` whose `content` is a part array. Nonempty `tool_calls` are copied only for assistant messages; `tool_call_id` and `name` are copied when present.

Canonical history projection restores completed embedded tool results, including validated nested transcript results, as transient tool messages when no durable result row exists. This keeps call/result pairs complete on follow-up requests without modifying saved history or duplicating durable results.

A tool-calling assistant row stores all of its text, including what the model wrote after the tool results. Foreground and background tool loops save each call's `text_offset` in `data.tool_calls`: the length of that text when the call's iteration ended. Native sends replay such a row in its original order (text before, the calls, their results, then the later text). Rows without usable offsets, such as older rows or edited text, are sent as one message as before.

Native chat excludes a saved question and its empty failed or stopped reply before preparing a new request. Retry supplies the selected question explicitly. Partial replies and tool calls keep their history. The builder still combines adjacent user messages from imported history or explicit continuation into one turn, preserving each part in order. Image `messageIndex` values refer to the builder's input messages.

Stored `file_hashes` is a **JSON-serialized array**, not a space-separated or comma-separated string. Use `serializeFileHashes` from `~/db/files-util`, or the [message-file helpers](/documentation/database/message-files), when constructing it. The builder also accepts binary image/file content; views respect their byte offsets.

## Image options

| Option | Default | Behavior |
| --- | --- | --- |
| `maxImageInputs` | 8 | Maximum selected image candidates across history, keeping the newest after dedupe; zero excludes image candidates. Explicit file parts remain. |
| `dedupeImages` | true | Keeps the first occurrence of a reference. |
| `acceptsImageInput` | true | `false` replaces each message's images with a short text note, for a model whose catalog input modalities lack `image`. |
| `imageInclusionPolicy` | `all` | `all`, `recent`, `recent-user`, or `recent-assistant`. |
| `recentWindow` | 12 | The last N messages in the entire history, then role filtering for the role-specific policies. It is not the last N messages of that role. |
| `filterIncludeImages` | none | Optional synchronous or async callback over candidates before final selection. |
| `debug` | false | Accepted option; current implementation suppresses debug logging. |

A `BuildImageCandidate` has `hash`, `role`, and `messageIndex`. Policies apply to image candidates, not to ordinary file parts. Image count limiting is not token budgeting. Native chat passes `acceptsImageInput: false` only when the selected model's catalog entry lists input modalities without `image`; unknown metadata keeps images. A new image attached for such a model is refused before any write with reason `unsupported_input`.

## Attachment hydration

Local hashes load file metadata and blobs. Only metadata classified as an image with a supported raster MIME becomes an image part. Generic files with image-looking MIME remain files. Non-image hashes are excluded from image candidates. Saved user audio is reconstructed from its workspace file hash.

Supported raster data URLs can pass through after validation. Image-like remote URLs are fetched and checked by response MIME. Remote/blob fetch hydration has an eight-second timeout and a 5 MiB blob-size cap; failures do not produce a usable image. Local hash and binary hydration do not use that remote-fetch cap. Base64 encoding increases payload size, so upstream file/request limits still matter.

Explicit file content has its own behavior: a valid data URL or HTTP(S) URL can be used as file data; binary values and local hashes are converted; blob references need hydration. A blob URL cannot be sent directly to a remote model.

Hydrated references are cached in memory for the current workspace-scoped message build. The cache is bounded to 64 entries and 32 MiB of strings. Do not log attachment data, URLs, or the prepared provider payload.

## Handle failures

Attachment preparation can throw `AttachmentHydrationError` with `code: 'ATTACHMENT_HYDRATION_FAILED'`, `messageIndex`, optional filename, and a reason: `missing`, `unsupported`, `unavailable`, `invalid`, or `not-image`. It does **not** silently drop an attachment that failed hydration and proceed with a changed request.

The native composer shows **Attachment could not be read** if preparation fails and keeps the draft text and attachments. The shared error code is `ERR_ATTACHMENT_HYDRATION_FAILED` and the notice guides the user to remove or reattach the file. See `app/core/auth/openrouter-build.ts` for the source contracts and [chat types](/documentation/types/chat-types) for internal message shapes.

## Audio input

Attach a WAV or MP3 in the composer, or select **Ask in chat** on its Files entry. The model catalog must list `audio` under `architecture.input_modalities`. For an eligible model the builder sends an `input_audio` part containing the original base64 samples and the `wav` or `mp3` format. This works for a recorded WAV and for a supported audio file imported separately. Text remains the default output modality.

MP4 and WebM attachments use the native `video_url` part when the catalog lists `video` as an input. Uploading an image, recording or video that the selected model cannot read shows a warning toast. Send stays disabled while the incompatible file is attached. Hover over the warning icon beside Send, tap it, or press Enter while it has keyboard focus to open the same card. Select **Choose model** to open the model catalog. Switching to a compatible model or removing the file clears the warning.

When a draft contains audio, the composer prompts for a compatible model. If chat history containing a recording is replayed to a text-only model, OR3 includes a short filename notice and keeps the recording in Files. An unavailable original fails preparation for an audio-capable model so the user can recover the file or remove the attachment.
