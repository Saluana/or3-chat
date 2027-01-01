# Send your first message

This guide starts from an OR3 instance already open in your browser. To run one yourself, follow [Cloud setup](/documentation/cloud/setup) or [source development setup](/documentation/start/development-setup).

If you start on the OR3 website, type a question and press **Enter** or the blue arrow. OR3 Chat opens the question as an editable draft in a new tab. Review it and choose a model before sending. Your existing drafts stay in their tabs.

With workspace tabs enabled, `/chat#or3-draft-SGVsbG8gdGhlcmU` opens “Hello there” as a draft. The fragment contains up to 2,000 characters of single-line plain text encoded as unpadded Base64url (UTF-8). The link never sends a message automatically. Anyone who can see the link can read the draft, so keep sensitive details out of it.

To close the sidebar on a phone, swipe left from the right edge. Drag back toward the edge before lifting your finger to keep the sidebar open.

On phones with multiple workspace tabs open, swipe left for the next tab or right for the previous one. Swipe across the tab title if you're editing text, scrolling sideways, or using an embedded app. A short, slow drag snaps back. The first and last tabs stay at the ends.

Switching tabs on mobile updates the current browser history entry. You can still use the browser's navigation buttons to visit earlier pages.

On phones, the navigation bar below the composer hides while you type. You can still tap **Settings** or attach a file without dismissing the keyboard first. Your draft stays in the composer.

Tap **Chat** in the navigation bar to return to the start screen, **Search** to open the [command palette](/documentation/start/command-palette), **Plugins** to browse installed plugins, or **Dashboard** to manage your workspace. Plugins and Dashboard only appear when available.

If you use an input method editor for Japanese, Chinese or Korean, press **Enter** to confirm the word. Press **Enter** again to choose a mention, add a prompt tag or insert the first matching home widget.

## 1. Connect a model provider

OR3 supports OpenRouter and, when an OR3 server is available, direct OpenAI models. Model usage may cost money; check pricing with the chosen provider before chatting.

For local-first use, choose **Connect with OpenRouter** on the empty chat welcome card, or expand **Use an existing API key** to paste a key you already have. The sidebar also has a **Connect** control.

To use a direct OpenAI key instead, open **Dashboard → AI → OpenAI key**, save the key, and choose a model marked **OpenAI key** in the catalog. These requests are billed to your OpenAI account.

On a Cloud instance, sign in if requested. The operator may supply instance credentials or restrict personal keys. See [OpenRouter connection and troubleshooting](/documentation/auth/connect) and [direct OpenAI keys](/documentation/auth/reference#direct-openai-keys).

## 2. Choose a model and send a message

Open a chat and choose a model in **Settings → Model catalog**. The choice is saved for that chat; other open chats keep their own choices. In a narrow chat pane, select the current model in **Settings** to switch between favorites. If you have no favorites, that control opens the catalog. Type a short prompt such as “Give me three ideas for a weekend project.” Send it using the chat input's send control. The assistant response appears incrementally while it streams.

The input clears once your message is saved, without waiting for the model to respond. If sending is blocked before the message is saved, your draft and attachments stay in the input. If the model fails after saving, retry from the saved conversation.

Choose the system prompt for this chat in **Settings**. For an unsent chat, the selection is saved with its draft and restored after reload when browser storage is available. While sending, the send control shows progress, then becomes **Stop generation** while the response streams.

**Automatic system prompts** is off by default. Turn it on in **Dashboard → Settings → Experimental**. In a new chat using **Default**, OR3 asks the model configured under **AI Settings → Decision model** to choose among the saved prompts, the workspace default, and no system prompt. The decision provider receives excerpts of the first message, up to 512 recently updated saved prompts, and the master prompt. If the decision is unavailable, the chat uses the workspace default.

The selection applies to the first reply and is saved for follow-up messages. The model can select **Disabled**, which omits the saved and master system prompts. Choosing a specific prompt or **Disabled** before sending takes precedence. You can change the selection anytime in chat **Settings**.

You can open **Settings** while a response streams to inspect the current setup and chat memory. Controls that cannot change during generation remain disabled until it finishes.

Plugins and ready connectors start enabled in new chats. In **Settings**, use the switch beside
**Plugins & Connectors** to turn both off or back on. Open the row to switch plugins
and connectors independently or choose individual tools. Your individual choices are
kept when you suspend a group. Change the defaults for future chats in **Dashboard → Settings → AI Settings**.
The connector default is also available in **Dashboard → Connectors**.

If the warning icon appears beside **Send**, hover over it or select it to see what needs attention. If your model cannot use an enabled plugin or connector, you can switch models or continue without those tools.

Use the paperclip or drop a file on the composer to attach it. Select **×** on its thumbnail to remove it from the draft. To refer to a document at a specific point in your message, type **@** and select the document.

Choose a model with the capabilities your request needs. For an image or file, use the attachment control and select a compatible model. Wait for **Send message** to become available while OR3 prepares your attachments. A text-only model cannot be assumed to understand an image. If an attachment cannot be prepared, remove it or reattach the original file and try again. Sent attachments keep their selected filenames, even when two selections share the same file contents.

### Send a follow-up while the model replies

While a reply is streaming, typing replaces **Stop generation** with the send arrow. Choose **Send after this reply** to queue your message. Clear the input or queue the message to bring **Stop generation** back. You can also press **Enter** if that normally sends your message. Follow-ups appear above the input. You can edit or remove them before they send. While editing a queued message, press **Ctrl+Enter** or **Command+Enter** to save. Plain **Enter** adds a line. **Escape** cancels the edit unless your keyboard is still composing text. If an edit is too large to save, it stays open so you can shorten it. The previous version stays in the queue. Switching chats on this page keeps unfinished edits separate from that version. Return to the chat to save or cancel the edit. Save before reloading the page. Each follow-up waits for the previous reply to finish.

Choose **Send now** beside a queued message to stop the current reply and send that message first. Your draft stays in the input.

To change direction immediately, press and hold the same send arrow, then release. On desktop you can also click it while holding Command or Ctrl. OR3 stops the current reply, keeps the partial text and sends your instruction as a new message before the other follow-ups. This starts a new model request and may cost extra.

**Stop generation** pauses the queue. A failed reply or an unconfirmed stop also leaves messages unsent. If you leave the chat or reload this browser tab, check the queue when you return. Use the arrow beside a paused message to send it. Check the conversation before resending a message marked **May have been sent**.

If browser storage fails after sending starts, the queue pauses. A message already saved in the chat leaves the open queue. After reloading, check the chat before resending because the browser may still have an older copy of the queue.

The queue stays in this browser tab until you close it or sign out. Attachments depend on the original files remaining available.

## 3. Check that your work is saved

After the response completes, reload the page and reopen the chat from the sidebar or [command palette](/documentation/start/command-palette). Your conversation should still be there in the same browser profile and workspace.

Use the stop control to cancel an active response. Server background behavior depends on the instance's configuration; do not assume that closing the browser always stops generation.

**Retry** and **Continue** use the current model, thinking switch and reasoning effort. OR3 remembers your choices for the chat. When pasting both plain text and an image, the composer prefers editable text. An image without plain text attaches normally.

A failed response keeps its error in the conversation after reload. Use **Retry message** to retry the saved turn, or continue with a new message. A stopped response keeps any accepted partial text.

Use **Edit message** to update a saved message. Press **Escape** to cancel and return focus to **Edit message**, or **Ctrl+Enter** (**⌘+Enter** on Mac) to save. Tables, task lists and images stay in the message. While you edit, an image appears as a labeled placeholder.

## Pin chats and documents

Open the **...** menu on a chat or document in the sidebar and choose **Pin** (or **Unpin**), or right-click its tab at the top and choose **Pin to sidebar**. On Home, pinned items appear only under **Pinned**, below projects, most recently pinned first. Unpinning moves an item back to the date groups. Pins are saved with your workspace and sync with it.

## If something goes wrong

| Symptom | What to check |
| --- | --- |
| A key is requested | Connect OpenRouter, paste a key, or ask the Cloud operator whether instance credentials are configured. |
| Sign-in is requested | Sign in to OR3 Cloud before connecting or sending. |
| A model request fails | Read the error, check connectivity and provider account access, and try a model available to your account. |
| An attachment fails | Reattach it and check that the selected model supports its input type. |
| Saved drafts are full or an older draft prevents file deletion | Open **Settings → Saved drafts** in the chat. Expand a copy to review its text and attachment names. **Restore** copies it into this tab without sending it. OR3 saves the current draft first. Some copies may still be in use in another browser tab. Copy anything you need, then choose **Discard copy** and **Confirm discard**. Retry the save or deletion. |
| Saved work seems missing | Check the browser profile, site address, and active workspace before changing storage. |

Before clearing browser data, export the active workspace from **Workspace Backup**. Clearing site data can remove chats, documents, files, and your locally stored key.
