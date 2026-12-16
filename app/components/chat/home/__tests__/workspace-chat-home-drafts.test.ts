import { expect, it } from 'vitest';
import { writeWorkspaceHomeDraft, deleteWorkspaceHomeDraft, readWorkspaceHomeDraft } from '../workspace-chat-home-drafts';

it('rejects stale saves and clears without losing the newer tab’s layout and assets', async () => {
    const scope = crypto.randomUUID();
    const draft = { revision: 1, images: { icon: 'data:image/png;base64,QQ==' }, layout: null };
    expect(await writeWorkspaceHomeDraft(scope, draft)).toBe(true);
    const first = await readWorkspaceHomeDraft(scope);
    const second = await readWorkspaceHomeDraft(scope);
    expect(first).toEqual(draft);
    const newer = { ...draft, revision: 2 };
    expect(await writeWorkspaceHomeDraft(scope, newer, first)).toBe(true);
    expect(await writeWorkspaceHomeDraft(scope, { ...draft, images: {} }, second)).toBe(false);
    expect(await deleteWorkspaceHomeDraft(scope, second)).toBe(false);
    expect(await readWorkspaceHomeDraft(scope)).toEqual(newer);
    expect(await deleteWorkspaceHomeDraft(scope, newer)).toBe(true);
    expect(await readWorkspaceHomeDraft(scope)).toBeUndefined();
    expect(await writeWorkspaceHomeDraft(scope, draft, second)).toBe(false);
});
