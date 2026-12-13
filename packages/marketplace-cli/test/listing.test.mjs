import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CATALOG_CATEGORIES, CATALOG_TAGS } from '../src/contracts.mjs';
import { completeListing, diffListing, listingReadiness, readListing } from '../src/listing.mjs';

const valid = {
    category: 'utilities', supportUrl: 'https://example.org/help', privacyUrl: 'https://example.org/#privacy',
};

async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), 'or3-cli-listing-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return join(directory, 'listing.json');
}

test('reads an incomplete flat draft without inventing fields, preserving clears and trims', async t => {
    const file = await fixture(t);
    await writeFile(file, JSON.stringify({
        category: 'developer', name: ' My plugin ', summary: ' A summary ', supportUrl: ' https:// ',
        privacyUrl: '  ', icon: null, releaseNotes: 'Hello\r\nWorld', tags: null,
    }));
    assert.deepEqual(await readListing(file), {
        name: 'My plugin', summary: 'A summary', supportUrl: 'https://', icon: null,
        category: 'developer-tools', tags: null, releaseNotes: 'Hello\nWorld',
    });
});

test('returns safe validation and JSON errors with all invalid draft fields', async t => {
    const file = await fixture(t);
    await writeFile(file, JSON.stringify({ name: '', summary: 'a'.repeat(281), category: 'wrong', tags: ['bad'] }));
    await assert.rejects(readListing(file), error => {
        assert.equal(error.code, 'listing-invalid');
        assert.deepEqual(error.issues.map(item => item.file).sort(), ['listing.category', 'listing.tags', 'name', 'summary']);
        return true;
    });
    for (const raw of ['{"password":"do-not-echo",', '[]', 'null', '{"listing":{"supportUrl":"do-not-echo"}}']) {
        await writeFile(file, raw);
        await assert.rejects(readListing(file), error => {
            assert.equal(error.code, 'listing-invalid');
            assert.doesNotMatch(error.message + JSON.stringify(error.issues), /do-not-echo/);
            return true;
        });
    }
});

test('does not follow symlinks, read directories or parse a file of 64 KiB or larger', async t => {
    const file = await fixture(t);
    await writeFile(file, '{}'.padEnd(65535));
    assert.deepEqual(await readListing(file), {});
    await symlink(file, file + '.link');
    for (const path of [file + '.link', join(file, '..'), file + '.absent']) {
        await assert.rejects(readListing(path), { code: 'listing-invalid' });
    }
    await writeFile(file, '{}'.padEnd(65536));
    await assert.rejects(readListing(file), { code: 'listing-invalid' });
});

test('reports all missing review facts together with current options and grant-specific costs', () => {
    assert.equal(listingReadiness(valid).ready, true);
    for (const grant of ['network.http', 'ai.invoke']) {
        const result = listingReadiness({ privacyUrl: null }, [grant]);
        assert.equal(result.ready, false);
        assert.deepEqual(result.issues.map(item => item.file), [
            'listing.category', 'listing.supportUrl', 'listing.privacyUrl', 'listing.externalCostNote',
        ]);
        assert.deepEqual(result.categories, CATALOG_CATEGORIES);
        assert.deepEqual(result.tags, CATALOG_TAGS);
        assert.equal(listingReadiness({ ...valid, externalCostNote: 'Uses the customer’s account.' }, [grant]).ready, true);
    }
    assert.equal(listingReadiness(valid, ['settings.read']).ready, true);
    const invalid = listingReadiness({ ...valid, privacyUrl: 'http://example.org', tags: ['unknown'] });
    assert.deepEqual(invalid.issues.map(item => item.file), ['listing.tags', 'listing.privacyUrl']);
});

test('asks only for missing facts and lets the author skip them or correct invalid input', async () => {
    const answers = ['not-a-category', 'utilities', 'http://example.org', '', 'My own account.'];
    const prompts = [];
    const original = { supportUrl: valid.supportUrl };
    const filled = await completeListing(original, ['network.http'], async prompt => {
        prompts.push(prompt);
        assert.ok(answers.length);
        return answers.shift();
    });
    assert.deepEqual(filled, { ...original, category: 'utilities', externalCostNote: 'My own account.' });
    assert.deepEqual(original, { supportUrl: valid.supportUrl });
    assert.equal(prompts.length, 5);
    for (const category of CATALOG_CATEGORIES) assert.ok(prompts[0].includes(category));
    assert.equal(prompts.some(prompt => /support/i.test(prompt)), false);
    assert.deepEqual(await completeListing(valid, [], async () => assert.fail()), valid);
    assert.deepEqual(await completeListing({}, [], async () => ''), {});
});

test('computes sparse patches and never clears a saved field implicitly', () => {
    const detail = { proposedName: 'Mine', proposedSummary: 'The plugin', listing: {
        ...valid, tags: ['productivity'], screenshots: [{ path: 'ui.png', alt: 'View' }],
    } };
    assert.deepEqual(diffListing({}, detail), {});
    assert.deepEqual(diffListing({ summary: 'The plugin', name: 'Mine', tags: ['productivity'],
        screenshots: [{ alt: 'View', path: 'ui.png' }], privacyUrl: ' ' }, detail), {});
    assert.deepEqual(diffListing({ summary: '', tags: null, icon: null, category: 'data' }, detail),
        { summary: '', listing: { tags: null, category: 'data' } });
    assert.deepEqual(diffListing({ name: 'New name' }, detail), { name: 'New name' });
});
