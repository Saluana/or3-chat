# Image and video tools

On Cloud, install an image or video tool through the [plugin manager](/documentation/plugins/install-and-manage), approve its permissions and enable it for your workspace. Each works on its own. Install both to generate an image and animate it in the same chat. Hosts upgrading from the bundled tools need the packages enabled before starting new generations. Keep the old host running until outstanding jobs finish.

For local builds without the Cloud installer, an operator can unpack a reviewed, self-contained trusted tool ZIP under `extensions/local-tools/<package-name>/` before starting or building Chat. The folder must contain `client.mjs`. This runs trusted code with the privileges of the page. Only use packages you have verified. Remove its folder and rebuild to remove a local tool. Cloud ignores this directory.

Use a chat model with tool calling. Installed, enabled media plugins start on in new chats. Change them in **Dashboard → Settings → AI Settings → Default tools → Media**, or use **Chat settings → Plugins & Connectors → Media** for just one chat. An enabled tool can make a paid OpenRouter request when the chat model calls it. Charges use the environment’s existing OpenRouter credential policy. Static builds need a personal key. You can still chat with a direct OpenAI model without an OpenRouter key. If a media tool needs a missing key, connect OpenRouter before requesting generation again.

## Find a model or change a default

Enabling either plugin also selects **Search media models**, **Get media model rules** and **Set default media model** unless you switched them off separately. Search returns each match's usable settings and reference limits in one call. A simple request with the default model can go straight to generation. Lookups do not submit media jobs. Try these requests in chat.

- “Find the newest Nano Banana model and show its resolutions.”
- “Check the rules for HeyGen Video 1. Can it generate two seconds at 480p?”
- “What reference images can my default model accept?”
- “Make Nano Banana 3 my default for images.”
- “Make Veo 3.1 Fast my default for videos.”
- “Use Seedream 4.5 just for this picture.”
- “Reset my video default.”

Defaults are separate for each user and workspace. Naming a model for one generation leaves them unchanged. The result card shows the model ID. Catalogs are cached for five minutes per layer. Search groups models by provider and lists recent matches first. OR3 excludes models that require audio or hosted video inputs and image models that only produce unsupported formats such as SVG. Availability can still depend on OpenRouter account restrictions and credits. OR3 checks exact IDs, supported options and known reference dimensions before submitting. An unavailable default needs a new choice or a reset.

## Create, edit and animate

Under a generated image, open **Modify** and choose **Edit image**, **Animate** or **Create variation** to attach that image and add a suggestion to your draft. Adjust the text and send when ready. The action itself uses no credits. Enable a video tool to animate an image. Open **Image options** for **Copy image** or, on compatible devices, **Share image**.

For an image or video, open **⋯** to see the model or choose **Show in Files**. If you can edit the workspace, choose **Rename**, enter a name and select **Save**. The file keeps its extension. Renaming uses no generation credits.

If you forgot to enable Media, turn it on and say “try again” in the same chat. You can also use **Retry** on the original message. If there are several uploads, say which one to use.

OR3 uses equivalent model settings where possible, such as converting a 32:18 ratio to 16:9. It keeps the chosen model and duration. If the settings are incompatible, open **Details** on the card for more information.

- Ask “Generate a landscape photo of a cabin” and then “Make that cabin snowy.” Image generation supports up to four ordered references. For an edit, the first image is the source.
- Ask “Make five homepage mockups from this screenshot, each with a different layout.” You can also ask for several variations of the same prompt. Each image is a separate paid generation with its own preview and file. Numbered edits using the latest image start with the same original.
- Ask “Animate the snowy image with a slow push in.” Defaults depend on the installed tool and model. Video generation accepts durations of 1–20 seconds where supported. To animate one picture, Chat uses it as the first frame when supported. On models like Muse Video 2, it guides the scene instead, so the opening frame may differ. If you specify both start and end frames, choose a model that supports both. For subject or style guidance, ask to use up to four reference images instead of specifying frames. Video generation also accepts one reference clip. A model may support fewer references than OR3 allows. Private MP4 input needs a model supporting inline video, currently Gemini Omni.
- Ask “Extend the last clip by three seconds” or “Edit that video to add fog.” Editing and extension use a single MP4 source. The original stays in Files. Identical results reuse the existing file and preserve its title. Restore a file from Trash before referencing it.

### Continue a shot or add a scene

- “Keep this shot going for five more seconds” uses **extend**. The duration is additional time. The source determines framing. If your saved default cannot extend a private MP4, OR3 can use the tool’s compatible, permitted default for this request. Name a model to pin it. Prices can differ.
- “Cut to him walking home” creates a **new shot** with a compatible tool on a hosted server. The original stays in Files. OR3 sends the new prompt and selected image guidance to the provider and joins the shots locally on the server. Mention which character references to reuse. You can add another shot to the joined copy within the input limits.
- The original MP4 must be at most 120 seconds and fit the combined 20 MiB reference limit. The host needs FFmpeg and FFprobe. If joining fails after generation, OR3 tries to save the new shot separately. Retrieving an interrupted scene can also return just that shot.
- Expand an unsuccessful video operation for details. **Try another model** and **Generate next scene** prepare an editable draft. Review and send to start a new request. If a submission is uncertain, check Files first.

## Generate several results together

Ask for several mockups or an image and an independent video in one message. When the chat model issues the calls together, up to five independent generations can run at once. Each result appears as it finishes and keeps its place in the reply. An animation that uses the latest image waits for the preceding generation. Numbered variations use the same original image.

Each submitted request can incur a charge. A failure stops new image submissions for that reply. Requests already in flight may still finish and incur charges. Check Files before asking for the remaining results.

## Choose a reference

Attach media to the current message or ask to reuse a completed generation in this chat. Specify which file to edit if several are available. For a result outside the conversation, attach it from Files.

Click an image to open the viewer. Choose **Image options** for image actions. For a video, choose **Full screen** below the player. Press Escape or choose **Close preview** to return. **Copy image** puts the picture on your clipboard. **Download** saves the original image or video to your device.

Attach a picture or clip, describe what you want and send the message. The attachment stays visible with your original text. Image tools can use attached images. Video tools can use images or MP4 clips. With a text-only chat model that supports tools, OR3 passes a numbered reference to the model and sends the media to the generation provider when the tool runs. Compatible chat models still receive normal attachments. Use PNG, JPEG, WebP and MP4, up to 20 MiB combined per generation. Workspace storage limits still apply. Retrying uses the original attachments in their saved order. Restore missing files or re-enable a required media tool before retrying.

## Pending or missing results

Each image and video card measures elapsed time from the start of its own tool call. Running background timers keep counting when you scroll, switch chats or refresh. The timer disappears when generation finishes. **Loading preview** means OR3 is waiting for the saved result or loading the file. If this takes longer than usual, **Reload preview** checks for the existing file without submitting another generation. The animation follows your reduced motion setting.

If OR3 loses the saved reply during streaming, it stops writing to that reply. If both message records are missing, OR3 can restore the original text to the empty composer in the same tab. Check Files before resending. Reattach any source files you need.

OR3 reports the selected model and a short, redacted provider error when available. Each reply can request up to six images and one video. The server counts image and video submissions separately, allowing six images and four videos per user per minute across replies. Stricter workspace and account limits still apply. Chat blocks repeated image numbers. Previously saved mockups remain in Files. OR3 can retry temporary video status, download and storage failures up to twice without paying for another generation. If the latest result cannot be verified, attach it from Files before editing.

When Cloud uploads are paused or Files rejects the requested format, OR3 checks before starting a new generation. Existing video jobs can still be retrieved. If a storage service asks OR3 to wait, the background worker can wait up to a minute per retry. Storage limits still apply when the result arrives.

On [supported Cloud deployments](/documentation/cloud/background-execution#durable-server-tools), generation, model search and rule lookup can continue after the server accepts the chat, even if you close the tab. OR3 automatically uploads results to the existing workspace storage provider. Files and results appear as the workspace syncs. Model defaults are captured at send time. Keep the tab open when asking to change a default or use another browser-only tool.

On other deployments, generation runs in the foreground. Keep the page open until the results are saved. Local and offline storage accept generated results up to 50 MiB. A lower workspace policy still applies. Ordinary uploads default to 20 MiB. If storage is full or the result is too large, you can preview it in the reply. Choose **Download unsaved image** or **Download unsaved video** immediately. Up to six results stay in memory for up to 15 minutes each. The oldest downloads are removed first when the combined size exceeds 128 MiB. Reloading or closing the page loses this temporary copy.

A finished result is saved in Workspace Files and shown in the reply. Video jobs are normally polled every five seconds. If the connection drops while checking or downloading a video, OR3 retries retrieval using the saved job ID. When you reopen the conversation, OR3 can resume an interrupted job automatically. If retrieval still fails, choose **Retrieve existing video** on the result card. This checks the original job without paying for another generation. The reply uses the recovered file from Files when you reopen the chat. The encrypted recovery handle expires 24 hours after submission and requires the same account, workspace and OpenRouter connection. If access changes during rendering, restore access and use the original OpenRouter connection to retrieve the video. An approved update to the same plugin can continue polling. The provider may expire the video sooner. Reattach a retrieved clip from Files before asking for a follow-up edit.

If foreground generation is interrupted, **Retrieve existing video** on an eligible card in the same tab checks the previous job without submitting a new one. Tab storage, the original account and credential, and an unexpired job are required. Reattach a recovered file from Files to reuse it. Closing the tab can lose recovery information. Foreground image requests cannot be recovered after disconnect. A replacement background worker can finish registering an uploaded file or resume a saved video job. An image may be lost if the worker stops before the storage provider receives it. If the provider outcome is unknown, OR3 stops instead of submitting another paid request. Stopping chat does not guarantee cancellation or a refund from the provider. Check Files before repeating a paid request.

## Integration

`get_media_model_rules` takes `kind` and an optional exact `model` ID. Omit the ID to inspect the saved default. The tool reads the same cached catalog as generation and combines provider options with OR3 limits. Provider metadata can omit restrictions. Chat leaves resolution unspecified by default and excludes 1K for Seedream 4.5 because the provider rejects it below its pixel minimum.

`search_media_models` accepts `kind` (image or video), optional `query`, `provider` and `offset`. It returns the default, six matches per page and a continuation offset. Each match includes `actions`, `references` and `parameters` using the generation tool's argument names and limits. `set_media_default` accepts `kind` and an exact `model` ID or `reset`. Both generation tools take an optional `model` override, resolution, aspectRatio, quality and seed. Images also accept background and outputFormat. Videos accept duration. Only models with optional audio expose generateAudio. Muse Video 2 includes sound automatically. Provider-specific passthrough options, public source URLs and non-raster formats are outside these tools.

For a batch, call the image tool once per requested image with `imageIndex` numbered from 1. Without an index, distinct prompts are accepted and repeated prompts are blocked. The index stays in OR3. Each provider call requests one image, including on models without native batch support.

Use the [provider SDK](/documentation/plugins/plugin-sdk#trusted-openrouter-media-operations) to register a managed tool. Model arguments use `upload:<label>` for earlier uploads, `attachment:1` for the current message, `latest:image`, `latest:video` or explicit workspace file IDs. OR3 validates references and sends inline bytes to OpenRouter. The internal server route `POST /api/openrouter/media` accepts only the supported plugin arguments and inline references or a signed polling receipt. It checks workspace access, model availability and request limits. Static builds call OpenRouter directly. The packages require no separate SDK key or public media host.

[Image API](https://openrouter.ai/docs/guides/overview/multimodal/image-generation) · [Video API](https://openrouter.ai/docs/guides/overview/multimodal/video-generation)
