# or3-chat: neckbeard review of TipTap

Reviewed on 2026-12-21 against `or3-cloud` at commit `2fadda93e`.

**35 findings: 2 P1, 21 P2, 12 P3.** The two worst: pasting a phone number into a document makes that document unopenable, and fixing a typo in a reply destroys its tables, task lists and images. P1 means fix promptly. P2 means a concrete defect in correctness, reliability or user-visible behavior. P3 means duplication, dead code and smaller losses.

Line numbers describe the reviewed commit, before the fixes. The 20 document editor issues in the October document-editor report (archived at commit `ec130227f`) are already remediated and are not repeated here.

## Remediation progress

- [x] 01 Paste a phone number, lose the document
- [x] 02 Fix a typo, shred the table
- [x] 03 Undo gives you someone else's draft
- [x] 04 Undo empties your system prompt, then autosaves the crime
- [x] 05 The Document AI prompt remembers the last document
- [x] 06 Press Tab once, get the word twice
- [x] 07 Escape accepts one letter
- [x] 08 Focus counts as typing
- [x] 09 Type while it thinks, get nothing
- [x] 10 `Array<T>` goes in, `Array` comes out
- [x] 11 "We kept your prompt", minus the mentions
- [x] 12 One unknown mark, one blank draft
- [x] 13 Shift+Enter, the word welder
- [x] 14 Review cards drawn on yesterday's document
- [x] 15 An image of nothing, saved forever
- [x] 16 `javascript:`, but wearing a hat
- [x] 17 A pipe in a cell moves the furniture
- [x] 18 Save as document, minus the pictures
- [x] 19 A plugin appends a line and deletes your paragraph
- [x] 20 Paste too much, receive nothing
- [x] 21 Replace, replace, replace the same word
- [x] 22 The whole message, serialized, for every keystroke
- [x] 23 Edit mode hides the formatting you are editing
- [x] 24 History preview without the spaces
- [x] 25 A private text extractor, slightly wrong
- [x] 26 Five functions named `textOf`
- [x] 27 A loading state nobody loads
- [x] 28 Three ways to ask where the cursor is
- [x] 29 Links in a box that sends plain text
- [x] 30 An export with no imports
- [x] 31 Hot reload deletes a global that never existed
- [x] 32 Press Start 2P, press nothing
- [x] 33 Comments pointing at a file that is not there
- [ ] 34 Generated images still vanish from saved documents — Deferred. Saving one means copying its bytes into document file ownership, which is a storage change.
- [ ] 35 Raw HTML in a reply is still flattened on edit — Deferred. A safe fix needs a verbatim HTML node and a decision on how it looks.

## Verification

- The new regression tests cover findings 01–22, 24, 25 and 29. With the sources reverted to `2fadda93e`, 42 of the tests failed. The tests for 05, 19 and 29 were added after that run and checked against the old code separately.
- 01, 02, 03, 06, 07 and 23 were also exercised in Chromium against the development server, with message editing at 1280px and 390px.
- The existing Chromium journeys pass: all 49 document tests and 38 chat tests for drafts, sending, retries and message editing.
- Not checked: Safari, Firefox, touch input, IME composition, a live provider and a deployed instance.

---

# P1

## 01 — [P1] Paste a phone number, lose the document

**Location:** [document-editor-schema.ts](app/utils/documents/document-editor-schema.ts#L15) line 15, [validate-document-content.ts](app/utils/documents/validate-document-content.ts#L32) line 32.

```ts
StarterKit.configure({ heading: { levels: [1, 2, 3] } }),
```

TipTap's Link accepts `tel:`, `sms:` and `ftp:`. The document validator rejects them with "The document contains an unsafe link." The editor happily creates what the loader refuses to read, and autosave makes sure the disagreement is permanent.

**Consequence:** Paste a contact page, close the tab, and the document will not open again. History restore, Markdown export and chat's document tools hit the same wall.

**Evidence:** Reproduced with a pasted `<a href="tel:…">` and with a reply saved as a document.

**Fix:** One `DocumentStarterKit` applies the document link policy wherever links are made. Pasted text stays, without the link. Documents that already hold such a link now open with that text unlinked, and the saved row is not touched until the user edits.

## 02 — [P1] Fix a typo, shred the table

**Location:** [MessageEditor.vue](app/components/chat/MessageEditor.vue#L172) line 172.

```ts
const extensions = [StarterKit.configure({ codeBlock: {}, text: false }), MessageText, MessageMath, Markdown];
```

This editor parses Markdown into a schema with no table, no task list and no image, then writes the schema back over the message. Anything it did not recognise is flattened or dropped.

**Consequence:** Change one word in a reply and its table becomes loose words, its checkboxes become bullets, and its image is gone. The save is silent and permanent.

**Evidence:** Reproduced for all three.

**Fix:** Add table, task list and image nodes. The image node shows a labelled chip and never requests its address, because chat blocks remote images on purpose.

---

# P2

## 03 — [P2] Undo gives you someone else's draft

**Location:** [ChatInputDropper.vue](app/components/chat/ChatInputDropper.vue#L1787) lines 1787 and 1902.

```ts
if (editor.value) editor.value.commands.clearContent(false);
```

`emitUpdate: false` suppresses an event. It does not suppress history. Every swap of the composer's content between tabs, chats and accounts is one ordinary undo step.

**Consequence:** Switch tabs, press Ctrl+Z, and the previous tab's draft appears in this one and is saved there. After an account switch, it is the previous account's draft.

**Evidence:** Reproduced for tab and account switches.

**Fix:** `replaceEditorDocument()` installs a fresh editor state, so history starts with the content on screen.

## 04 — [P2] Undo empties your system prompt, then autosaves the crime

**Location:** [PromptEditor.vue](app/components/prompts/PromptEditor.vue#L363) lines 363-373.

The editor mounts empty and then loads the prompt with `setContent`. Undo therefore goes back to empty, or to the prompt opened before this one. That counts as an edit, and edits autosave.

**Consequence:** One extra Ctrl+Z replaces a system prompt with nothing, or with a different prompt.

**Evidence:** Reproduced.

**Fix:** Load prompts through `replaceEditorDocument()`.

## 05 — [P2] The Document AI prompt remembers the last document

**Location:** [DocumentAiPromptEditor.vue](app/components/documents/DocumentAiPromptEditor.vue#L180) lines 180-185.

The same mistake in a third editor: switching documents replaces the prompt with an undoable `setContent`.

**Consequence:** Undo in document B brings back the instruction written for document A.

**Fix:** Watch `documentId` and start fresh history when it changes.

## 06 — [P2] Press Tab once, get the word twice

**Location:** [EditorAutocomplete/TiptapExtension.ts](app/plugins/EditorAutocomplete/TiptapExtension.ts#L387) lines 387, 598 and 856.

Tab has two handlers: a DOM listener and a keymap entry. The plugin state also checks "did the user type the first letter of the suggestion?" before it checks "did the user accept it?". When the last inserted letter equals the first letter of the suggestion, acceptance looks like typing, the suggestion survives, and the second handler accepts it again.

**Consequence:** Accepting `yesterday` after `say` writes `sayyesterdayesterday`.

**Evidence:** Reproduced.

**Fix:** One handler, one `insertSuggestion()`, and explicit outcomes are read before anything is inferred.

## 07 — [P2] Escape accepts one letter

**Location:** [EditorAutocomplete/TiptapExtension.ts](app/plugins/EditorAutocomplete/TiptapExtension.ts#L598) lines 598-640.

The same ordering bug. Escape sends "clear", but the typing check runs first and returns early. If the letter before the caret matches the suggestion, Escape trims one character off and leaves the rest on screen.

**Consequence:** The user dismisses a suggestion and it stays, now misspelled. Arrow keys and Backspace share the fault.

**Evidence:** Reproduced for Escape, ArrowRight and Backspace.

**Fix:** Handle "cleared" first.

## 08 — [P2] Focus counts as typing

**Location:** [EditorAutocomplete/TiptapExtension.ts](app/plugins/EditorAutocomplete/TiptapExtension.ts#L598) lines 598-640.

The typing check never asks whether the document changed. Focus, decoration refreshes and every other metadata-only transaction compare the same old character against the suggestion.

**Consequence:** Suggestions vanish or lose their first letter when nothing was typed.

**Evidence:** Reproduced.

**Fix:** Compare the text that was actually inserted. Leave the suggestion alone for metadata-only updates and for edits elsewhere in the document.

## 09 — [P2] Type while it thinks, get nothing

**Location:** [EditorAutocomplete/TiptapExtension.ts](app/plugins/EditorAutocomplete/TiptapExtension.ts#L268) lines 268-271.

```ts
if (latestState?.loading) {
    return;
}
```

Typing during a request queues a new one. The queued one sees the old one still loading and quits. The old one then finishes, notices the text has changed, and throws its answer away.

**Consequence:** The user pays for a completion nobody sees and gets no suggestion until they type again after it finishes.

**Evidence:** Reproduced.

**Fix:** Abort the outdated request when the text changes, so the queued one can run.

## 10 — [P2] `Array<T>` goes in, `Array` comes out

**Location:** [ChatInputDropper.vue](app/components/chat/ChatInputDropper.vue#L2603) lines 1787 and 2603.

```ts
editor.value.commands.setContent(t, { emitUpdate: true });
```

`setContent` parses a string as HTML. The strings here are plain text: prompts sent by plugins and drafts saved without editor JSON.

**Consequence:** Generics, tags and comparisons are eaten as markup, and every line break collapses into a space. The user sends a different message from the one they saw.

**Evidence:** Reproduced.

**Fix:** Build a document whose `getText()` equals the input exactly.

## 11 — [P2] "We kept your prompt", minus the mentions

**Location:** [ChatInputDropper.vue](app/components/chat/ChatInputDropper.vue#L2539) line 2539.

When a send fails, the composer restores a plain-text copy. The original document is sitting in `submittedEditorDoc` a hundred lines above.

**Consequence:** Mentions come back as dead text, so the retried message no longer attaches the files or chats it names. Paragraph spacing doubles too.

**Evidence:** Reproduced.

**Fix:** Restore the submitted document.

## 12 — [P2] One unknown mark, one blank draft

**Location:** [ChatInputDropper.vue](app/components/chat/ChatInputDropper.vue#L783) lines 783-797 and 1787.

`contentForEditor()` converts nodes the editor does not know, but ignores marks, and can produce an empty text node, which TipTap also rejects. The restore path skips the function entirely.

**Consequence:** Remove a composer plugin, or load a draft saved by an older version, and the draft restores as an empty box. It looks lost.

**Evidence:** Reproduced.

**Fix:** Drop unknown marks, never emit empty text, and use the function on every restore path.

## 13 — [P2] Shift+Enter, the word welder

**Location:** [prompt-utils.ts](app/utils/chat/prompt-utils.ts#L52) lines 52-60.

`promptJsonToString` knows seven block types and has never heard of `hardBreak`.

**Consequence:** A prompt reading "Be brief" ⏎ "Use tables" reaches the model as `Be briefUse tables`. It also builds a new `Set` for every node it visits.

**Evidence:** Reproduced.

**Fix:** Treat a hard break as a line boundary, with one module-level set.

## 14 — [P2] Review cards drawn on yesterday's document

**Location:** [DocumentAiHunks/TiptapExtension.ts](app/plugins/DocumentAiHunks/TiptapExtension.ts#L388) lines 388-400.

The plugin rebuilds its decorations from `editor.state.doc` inside `apply()`. At that moment the editor still holds the previous document. The new one is `tr.doc`.

**Consequence:** Accept a hunk or change text above one, and the remaining review cards and highlights sit at stale positions until something else refreshes them.

**Evidence:** Reproduced.

**Fix:** Pass `tr.doc` to every builder and anchor function.

## 15 — [P2] An image of nothing, saved forever

**Location:** [or3-document-image.ts](app/extensions/or3-document-image.ts#L34) line 34.

```ts
return [{ tag: 'figure[data-or3-image]' }];
```

Any matching `<figure>` becomes an image node, including one that names no file. The validator then rejects the document for holding an image without a hash.

**Consequence:** Another route to finding 01: paste, autosave, locked out.

**Evidence:** Reproduced.

**Fix:** Parse the figure only when it has a hash.

## 16 — [P2] `javascript:`, but wearing a hat

**Location:** [document-href.ts](app/utils/documents/document-href.ts#L6) line 6.

The scheme check expects a letter first. Browsers ignore control characters at that spot. `\u0001javascript:…` therefore passes the document policy as a harmless relative path.

**Consequence:** The document's own policy does not hold by itself. TipTap's separate check strips these today, so this is defence in depth, not a demonstrated exploit. AI inserts rely on this function directly.

**Fix:** Reject control characters.

## 17 — [P2] A pipe in a cell moves the furniture

**Location:** [document-to-markdown.ts](app/utils/documents/document-to-markdown.ts#L61) line 61.

`tiptap-markdown` writes cell text as is. It does not escape `|`, and it drops column alignment and line breaks inside cells.

**Consequence:** A cell containing `a|b` shifts every later column, so the download is a corrupt table. Message editing inherits the same serializer.

**Evidence:** Reproduced.

**Fix:** A shared `MarkdownTableKit` escapes pipes, keeps alignment and writes breaks as `<br>`. Merged cells fall back to HTML.

## 18 — [P2] Save as document, minus the pictures

**Location:** [markdownToTipTapDoc.ts](app/utils/chat/markdownToTipTapDoc.ts#L95) line 95.

The conversion schema has no image node, so Markdown images disappear without a word.

**Consequence:** Saving a reply as a document loses every image address, and the user finds out after deleting the chat.

**Evidence:** Reproduced.

**Fix:** Keep a remote image as a link. Generated images are finding 34.

## 19 — [P2] A plugin appends a line and deletes your paragraph

**Location:** [pane-plugin-api.client.ts](app/plugins/pane-plugin-api.client.ts#L414) lines 248-267 and 414-421.

```ts
const merged = patchDoc(st?.record?.content, patch);
```

`patchDocumentContent` merges onto the last *saved* row and stages the result over `pendingContent`, which holds the edits still waiting for autosave. It also writes into the saved row in place. `getActivePaneData()` reads the same stale row.

**Consequence:** Type a paragraph, let a plugin append within the save delay, and the paragraph is replaced by the older version.

**Evidence:** Reproduced by test.

**Fix:** Start from the staged content, build a new object, and give snapshots the same source.

## 20 — [P2] Paste too much, receive nothing

**Location:** [TemplateParagraphEditor.vue](app/components/dashboard/templates/TemplateParagraphEditor.vue#L127) lines 64 and 127-130.

A paste that crosses `maxlength` is discarded whole, with no message. A paste from Windows keeps its `\r`, which counts against the limit and is saved.

**Consequence:** Ctrl+V appears broken.

**Evidence:** Reproduced.

**Fix:** Keep the part that fits, like a native field, and normalize line endings.

## 21 — [P2] Replace, replace, replace the same word

**Location:** [DocumentEditorRoot.vue](app/components/documents/DocumentEditorRoot.vue#L2028) lines 2028-2029.

```ts
findIndex.value = index - 1;
findNext();
```

After a replacement the match list is rebuilt, and the code goes back to the same index. If the replacement contains the search text, that index is the replacement.

**Consequence:** Replacing `foo` with `foobar` gives `foobarbar`, then `foobarbarbar`, and never reaches the second `foo`.

**Evidence:** Reproduced.

**Fix:** Select the first match after the inserted text.

## 22 — [P2] The whole message, serialized, for every keystroke

**Location:** [MessageEditor.vue](app/components/chat/MessageEditor.vue#L209) lines 209-225.

The output is debounced by 200 ms. The work is not: each keystroke converts the entire message to Markdown, stores the string, and cancels the timer that would have used the previous one.

**Consequence:** Typing cost grows with message length, and nearly all of it is thrown away. The slowdown was not measured.

**Fix:** Serialize when the debounce fires, on blur, or on save.

## 23 — [P2] Edit mode hides the formatting you are editing

**Location:** [MessageEditor.vue](app/components/chat/MessageEditor.vue#L285) lines 285-298.

The editor styles paragraphs and code blocks. The CSS reset removes everything else, so headings look like body text and lists have no markers or indentation.

**Consequence:** A structured reply turns into plain lines the moment you press Edit, and nobody can tell a heading from a sentence.

**Evidence:** Seen in Chromium.

**Fix:** Style headings and lists.

---

# P3

## 24 — [P3] History preview without the spaces

**Location:** [DocumentHistoryPanel.vue](app/components/documents/DocumentHistoryPanel.vue#L215) lines 215-225.

The preview joins every nested node with an empty string, so a list of "Milk" and "Eggs" previews as `MilkEggs`.

**Consequence:** The panel whose only job is to help you recognise a version shows text that was never in it.

**Fix:** One line per block and line break.

## 25 — [P3] A private text extractor, slightly wrong

**Location:** [SystemPromptsModal.vue](app/components/chat/SystemPromptsModal.vue#L1001) lines 1001-1025.

A 25-line copy of `promptJsonToString` with its own block list and its own missing hard break. The list, the search and the message the model receives disagree about what a prompt says.

**Consequence:** Search misses text that is there, and the next fix lands in one copy.

**Fix:** Delete it and call `promptJsonToString`.

## 26 — [P3] Five functions named `textOf`

**Location:** [document-ai-operations.ts](app/utils/documents/document-ai-operations.ts#L76) line 76, [document-ai-hunks.ts](app/utils/documents/document-ai-hunks.ts#L44) line 44, [message-actions.client.ts](app/plugins/message-actions.client.ts#L16) line 16, plus findings 24 and 30.

Same recursion, different separators, and only paragraphs get special treatment. A heading with one bold word reads `Quarterly  report` in one copy and spans three lines in another.

**Consequence:** The AI sees invented spaces, and previews show invented line breaks.

**Fix:** One `documentNodeText()` that recognises inline content by what it contains.

## 27 — [P3] A loading state nobody loads

**Location:** [EditorAutocomplete/state.ts](app/plugins/EditorAutocomplete/state.ts#L5) lines 5-6, [DocumentAiPanel.vue](app/components/documents/DocumentAiPanel.vue#L93) lines 93-94 and 641.

`isLoading` and `lastError` are read in three files and written in none, except once to reset an error that cannot occur.

**Consequence:** "Updating…" and the error text are unreachable, but every reader has to work that out.

**Fix:** Remove both, and pass a boolean.

## 28 — [P3] Three ways to ask where the cursor is

**Location:** [useDocumentAiAgent.ts](app/composables/documents/useDocumentAiAgent.ts#L131) lines 131-152, [document-ai-scope.ts](app/utils/documents/document-ai-scope.ts#L46) lines 46-47.

Three hand-written loops over every block to find the one holding the caret. ProseMirror already knows: `$from.index(0)`.

**Consequence:** Work proportional to document length, and three chances to get the boundary wrong.

**Fix:** Use `index(0)`, clamped for a caret at the document end.

## 29 — [P3] Links in a box that sends plain text

**Location:** [DocumentAiPromptEditor.vue](app/components/documents/DocumentAiPromptEditor.vue#L100) lines 100-113.

The AI prompt copies the composer's StarterKit options and forgets `link: false`. Both forget `underline`.

**Consequence:** A pasted URL becomes a live link that navigates away when clicked, and formatting is shown that the send will discard.

**Fix:** One shared `PLAIN_TEXT_STARTER_KIT`.

## 30 — [P3] An export with no imports

**Location:** [document-ai-index.ts](app/utils/documents/document-ai-index.ts#L199) lines 199-202.

`nodePlainText` is exported and called by nobody.

**Consequence:** A fifth candidate for the next person choosing a text helper.

**Fix:** Delete it.

## 31 — [P3] Hot reload deletes a global that never existed

**Location:** [mentions.client.ts](app/plugins/mentions.client.ts#L335) lines 335-338.

`window.__MENTIONS_EXTENSION__` is deleted on disposal. Nothing sets it.

**Consequence:** Readers go looking for the other half.

**Fix:** Delete the deletion.

## 32 — [P3] Press Start 2P, press nothing

**Location:** [PromptEditor.vue](app/components/prompts/PromptEditor.vue#L489) lines 489-491.

A scoped rule sets a retro font on headings. Vue scopes it to elements in the template, and the headings are created by ProseMirror, so it never matches.

**Consequence:** Dead CSS that would ignore the active theme if it ever worked.

**Fix:** Delete it.

## 33 — [P3] Comments pointing at a file that is not there

**Location:** [useEditorNodes.ts](app/composables/editor/useEditorNodes.ts#L410) line 410, [useEditorToolbar.ts](app/composables/editor/useEditorToolbar.ts#L171) line 171.

Both say the built-ins live in `DocumentEditor.vue`. They moved.

**Consequence:** Extension authors start in the wrong place.

**Fix:** Name the current files.

## 34 — [P3] Generated images still vanish from saved documents

**Location:** [markdownToTipTapDoc.ts](app/utils/chat/markdownToTipTapDoc.ts#L95) line 95.

Images made in chat are stored as `![file-hash:…](data:gif)` placeholders. The document conversion drops them, before and after this work.

**Consequence:** A reply with a generated chart saves as a document without it.

**Fix:** Not done. Convert the placeholder to an `or3Image` node and add a file reference for the new document. That touches file reference counts, so it needs its own change and tests.

## 35 — [P3] Raw HTML in a reply is still flattened on edit

**Location:** [MessageEditor.vue](app/components/chat/MessageEditor.vue#L172) line 172.

`<details>` and other HTML the schema lacks still become plain text when a message is edited.

**Consequence:** The remaining, rarer form of finding 02.

**Fix:** Not done. Hold unknown HTML in a verbatim node, like the image chip, and decide how it should look.
