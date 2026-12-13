import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import {
    CATALOG_CATEGORIES, CATALOG_TAGS, parseDraftListingMetadata, parseListingMetadata,
} from './contracts.mjs';

const limit = 64 * 1024;
const needsCosts = grants => grants.some(grant => grant === 'network.http' || grant === 'ai.invoke');
const issue = (field, code, message) => ({ file: field, code, message });
const schemaIssue = ({ path, code, message }) => issue(path, code, message);

function invalid(issues) {
    throw Object.assign(new Error(issues.map(problem => problem.message).join(' ')), {
        code: 'listing-invalid', issues,
    });
}

// Draft validation leaves omitted fields absent and distinguishes an explicit
// null from a property the author never provided. The review validator fills
// defaults, so its result must never be sent as a patch.
function draft(input) {
    const result = parseDraftListingMetadata(input);
    const issues = result.ok ? [] : result.issues.map(schemaIssue);
    if (input?.name !== undefined && (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 80)) {
        issues.push(issue('name', 'plugin-name-invalid', 'Plugin name must be 1–80 characters.'));
    }
    if (input?.summary !== undefined && (typeof input.summary !== 'string' || input.summary.length > 280)) {
        issues.push(issue('summary', 'plugin-summary-invalid', 'Summary must be 280 characters or fewer.'));
    }
    if (input?.listing !== undefined) {
        issues.push(issue('listing', 'listing-nested', 'Use a flat JSON object. Move listing fields to the top level.'));
    }
    if (issues.length) invalid(issues);
    const output = { ...result.value.value };
    for (const key of result.value.cleared) output[key] = null;
    if (input.name !== undefined) output.name = input.name.trim();
    if (input.summary !== undefined) output.summary = input.summary.trim();
    return output;
}

export async function readListing(file) {
    let input;
    try {
        if (typeof file !== 'string' || !file || !(await lstat(file)).isFile()) throw new Error();
        const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const stat = await handle.stat();
            if (!stat.isFile() || !stat.size || stat.size >= limit) throw new Error();
            const bytes = Buffer.alloc(stat.size);
            let offset = 0;
            while (offset < bytes.length) {
                const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
                if (!bytesRead) throw new Error();
                offset += bytesRead;
            }
            if ((await handle.stat()).size !== stat.size) throw new Error();
            input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        } finally {
            await handle.close();
        }
    } catch {
        // Parser and filesystem errors can echo file contents or private paths.
        invalid([issue('listing', 'listing-unreadable', 'Choose a regular, readable UTF-8 JSON file smaller than 64 KiB. Symlinks are unsupported.')]);
    }
    return draft(input);
}

export function listingReadiness(listing = {}, requestedGrants = []) {
    const fields = Object.fromEntries(Object.entries(listing ?? {}).filter(([, value]) => value != null));
    const result = parseListingMetadata(fields);
    const issues = result.ok ? [] : result.issues.map(schemaIssue);
    for (const [key, code, message] of [
        ['supportUrl', 'support-missing', 'Add an HTTPS support URL.'],
        ['privacyUrl', 'privacy-missing', 'Add an HTTPS privacy statement URL. A README section is fine.'],
        ...(needsCosts(requestedGrants)
            ? [['externalCostNote', 'costs-missing', 'Explain any network or AI costs and who pays.']] : []),
    ]) {
        if (!fields[key] && !issues.some(item => item.file === 'listing.' + key)) {
            issues.push(issue('listing.' + key, code, message));
        }
    }
    return { ready: !issues.length, issues, categories: [...CATALOG_CATEGORIES], tags: [...CATALOG_TAGS] };
}

export async function completeListing(listing = {}, requestedGrants = [], ask) {
    const output = { ...listing };
    const questions = [
        ['category', 'Category (' + CATALOG_CATEGORIES.join(', ') + ')'],
        ['supportUrl', 'Support URL (HTTPS)'],
        ['privacyUrl', 'Privacy statement URL (HTTPS, a README section is fine)'],
    ];
    if (needsCosts(requestedGrants)) questions.push(['externalCostNote', 'What costs apply for network or AI use, and who pays?']);
    for (const [key, question] of questions) {
        if (output[key] || output[key] === null) continue;
        let hint = '';
        while (true) {
            const answer = (await ask(hint + question + ' [Enter to finish in browser] ')).trim();
            if (!answer) break;
            const parsed = parseListingMetadata({ [key]: answer });
            const problem = !parsed.ok && parsed.issues.find(item => item.path === 'listing.' + key);
            if (problem) { hint = problem.message + ' '; continue; }
            output[key] = draft({ [key]: answer })[key];
            break;
        }
    }
    return output;
}

export function diffListing(listing = {}, detail) {
    const { name, summary, ...fields } = draft(listing);
    const patch = {};
    if (name !== undefined && name !== detail.proposedName) patch.name = name;
    if (summary !== undefined && summary !== detail.proposedSummary) patch.summary = summary;
    const changed = Object.entries(fields).filter(([key, value]) =>
        !isDeepStrictEqual(value, detail.listing?.[key] ?? null));
    if (changed.length) patch.listing = Object.fromEntries(changed);
    return patch;
}
