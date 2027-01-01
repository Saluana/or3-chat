import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, owner } from './fixture.ts';
import { collectMedia } from '../../src/adapters/acp/media.ts';
import type { MediaFile } from '../../src/adapters/types.ts';

test('media-only replies survive reload without putting file bytes in the event stream', (t) => {
    const f = fixture(t);
    const { requestId } = f.queue();
    const threadId = f.thread.id;
    f.store.markDispatched(owner, requestId);
    const files: MediaFile[] = [];
    const data = Buffer.from('private attachment contents').toString('base64');
    const block = { type: 'image', data, mimeType: 'image/png ; name="diagram.png"' };
    collectMedia(files, block);
    collectMedia(files, block);
    collectMedia(files, { type: 'resource_link', uri: 'file:///private/file.png' });
    assert.equal(files.length, 1);
    f.store.appendEvent(owner, {
        eventId: 'output', bindingId: 'binding', threadId, requestId, timestamp: 1001,
        type: 'message.complete', messageId: 'answer', role: 'assistant', content: '',
    }, files);
    f.store.markCompleted(owner, requestId);
    const store = f.reopen();
    const file = store.listMessages(owner, threadId).at(-1)?.media?.[0];
    assert.ok(file);
    assert.equal(file.mimeType, 'image/png');
    assert.equal(file.name, 'diagram.png');
    assert.equal(store.readMedia(owner, threadId, file.id), data);
    assert.equal(store.readMedia(owner, 'different-thread', file.id), undefined);
    assert.equal(store.readMedia('different-owner', threadId, file.id), undefined);
    assert.ok(!JSON.stringify(store.listEvents(owner, threadId)).includes(data));
});

test('sent attachments reopen from a single encrypted receipt after a retry', (t) => {
    const f = fixture(t);
    const dataBase64 = Buffer.from('test attachment').toString('base64');
    const input = {
        threadId: f.thread.id, idempotencyKey: 'same-upload', userText: '',
        hostGeneration: 1, bindingGeneration: 1, attachmentNames: ['test.png'],
        media: [{ name: 'test.png', mimeType: 'image/png', dataBase64, sizeBytes: 15 }],
    };
    assert.equal(f.store.storeTurn(owner, input).created, true);
    assert.equal(f.store.storeTurn(owner, input).created, false);
    const store = f.reopen();
    const messages = store.listMessages(owner, f.thread.id);
    assert.equal(messages.length, 1);
    const file = messages[0].media?.[0];
    assert.ok(file);
    assert.equal(store.readMedia(owner, f.thread.id, file.id), dataBase64);
    assert.ok(!JSON.stringify(messages).includes(dataBase64));
});

test('native forks re-encrypt attachments and keep original media scoped to its thread', t => {
    const { thread, store, reopen } = fixture(t);
    store.setDestination(owner, thread.id, 'parent');
    const dataBase64 = Buffer.from('test attachment').toString('base64');
    const { turn } = store.storeTurn(owner, {
        threadId: thread.id, idempotencyKey: 'upload', userText: 'Read this.',
        hostGeneration: 1, bindingGeneration: 1, attachmentNames: ['test.png'],
        media: [{ name: 'test.png', mimeType: 'image/png', dataBase64, sizeBytes: 15 }],
    });
    const fork = () => store.forkThread(owner, thread.id, 'or3-agent-branch', 'child');
    assert.throws(fork);
    store.markDispatched(owner, turn.requestId);
    store.markCompleted(owner, turn.requestId);
    const child = fork();
    const db = reopen();
    const parentFile = db.listMessages(owner, thread.id)[0]?.media?.[0];
    const childFile = db.listMessages(owner, child.id)[0]?.media?.[0];
    assert.ok(parentFile && childFile);
    assert.notEqual(parentFile.id, childFile.id);
    assert.equal(db.readMedia(owner, child.id, parentFile.id), undefined);
    assert.equal(db.readMedia(owner, child.id, childFile.id), dataBase64);
    assert.ok(!JSON.stringify(db.listEvents(owner, child.id)).includes(dataBase64));
});

test('keeps safe reply names and treats unknown embedded resources as downloads', () => {
    const files: MediaFile[] = [];
    const blob = Buffer.from('archive').toString('base64');
    const resource = (fields: Record<string, string>) =>
        collectMedia(files, { type: 'resource', resource: { blob, ...fields } });
    resource({ mimeType: 'application/zip', uri: 'file:///private/My%20work.zip?secret=1' });
    resource({ mimeType: 'application/zip', uri: 'file:///private/My%20work.zip?secret=1' });
    resource({ mimeType: 'application/x-other', name: 'dataset.or3' });
    resource({ mimeType: 'image/svg+xml', name: '../unsafe.svg', blob: 'QQ==' });
    resource({ mimeType: 'video/mp4', uri: 'file:///private/%2Fbad.mp4', blob: 'Qg==' });
    resource({ mimeType: 'application/zip', name: 'bad.zip', blob: 'not base64' });
    collectMedia(files, { type: 'resource', resource: { uri: 'file:///tmp/no-bytes.zip' } });
    assert.deepEqual(files.map(f => [f.name, f.mimeType]), [
        ['My work.zip', 'application/zip'], ['dataset.or3', 'application/octet-stream'],
        ['attachment-3.bin', 'application/octet-stream'], ['attachment-4.mp4', 'video/mp4'],
    ]);
    assert.equal(files[0].dataBase64, blob);
});
