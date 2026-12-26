import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import manifest from '../package.json' with { type: 'json' };
import { DEFAULT_ORIGIN, client, githubLink, parseCommand, pluginAt, waitForConfirmation } from './commands.mjs';
import { help, inventory, progress, render } from './output.mjs';
import { manageSkill } from './skill.mjs';

const version = manifest.version;
const bundledSdk = resolve(import.meta.dirname, 'sdk');
const sdkRoot = existsSync(resolve(bundledSdk, 'package.json')) ? bundledSdk : resolve(import.meta.dirname, '../../plugin-sdk');
const fail = (code, message, fields) => { throw Object.assign(new Error(message), { code, ...fields }); };
const cleanCommand = (command, origin) => command && !command.includes('--origin') ? command + ' --origin ' + origin : command;

async function run(options, ask) {
    const { command, parts, values, origin, nonInteractive } = options;
    const root = resolve(values.source || parts[0] || '.');
    if (command === 'skill') return manageSkill({ agent: values.agent ?? 'codex', action: parts[0], version });
    if (command === 'version') {
        const { changeVersion } = await import('./version.mjs');
        return changeVersion({ root: parts[1] ?? '.', version: parts[0], write: !!values.write });
    }
    const { api, auth, identity } = client(options, progress);
    if (command === 'login' || command === 'whoami') return identity(command === 'login');
    if (command === 'logout') {
        await auth.logout();
        return { status: 'signed-out', origin };
    }
    if (command === 'link') {
        const url = githubLink(root, origin);
        auth.openBrowser(url);
        return { status: 'link', origin, url, nextAction: 'connect-github-in-browser' };
    }
    const { createDraft, draftUrl, editListing, getDraft, submissionResult, validId } = await import('./draft.mjs');
    const { listingReadiness, readListing, completeListing } = await import('./listing.mjs');
    const { isPluginId } = await import('./contracts.mjs');
    const { inspectProject, prepareCandidate } = await import('./prepare.mjs');
    const listing = values.listing ? await readListing(values.listing) : {};
    const parameters = {
        root, sdkRoot, candidateDirectory: values.candidate, outputDirectory: values.out,
        trustedPackagePath: values['trusted-package'], sourceArchivePath: values['source-archive'],
    };
    let report;
    if (command === 'check' || (command === 'apply' && !values.resume)) {
        report = await inspectProject(root, { github: values.github });
        const facts = listingReadiness(listing, report.requestedGrants);
        const local = { ...report, listing: facts, exact: false,
            onlineChecks: ['account', 'plugin-ownership', 'version-availability', 'review-access'] };
        if (report.status !== 'ready') return { ...local, nextAction: 'rebuild-package' };
        if (command === 'check') {
            if (values.prepare || values.out || values.candidate || values['trusted-package'] || values['source-archive']) {
                const candidate = await prepareCandidate({ ...parameters, report });
                Object.assign(local, preview(candidate));
            }
            return { ...local, nextAction: facts.ready ? 'apply' : 'complete-listing' };
        }
    }
    if (values.resume && !validId(values.resume) || values.revise && !validId(values.revise)) {
        fail('invalid-submission', 'Choose an existing submission ID.');
    }
    const account = await identity(false, command === 'apply');
    const profile = account.profile;
    if (!profile) {
        if (!nonInteractive && command === 'apply') auth.openBrowser(account.url);
        fail('profile-required', 'Create your developer profile, then run the command again.', { url: account.url });
    }
    if (command === 'status') {
        let id = parts[0], build;
        if (!validId(id)) {
            const pluginId = id ?? await pluginAt(values.source || '.');
            if (!isPluginId(pluginId)) fail('invalid-plugin', 'Choose a valid plugin or submission ID.');
            const result = await api.json('GET', '/api/v1/developer/project-status?pluginId=' + encodeURIComponent(pluginId));
            build = result?.build;
            if (!result?.submission) return { origin, status: 'not-linked', pluginId, build, nextAction: build ? 'view-build' : 'apply' };
            id = result.submission.id;
        }
        const detail = await waitForConfirmation(api, await getDraft(api, id), values);
        return { origin, ...submissionResult(detail, origin, profile), build };
    }
    if (profile.status !== 'active') fail('publisher-inactive', 'This developer profile is ' + profile.status + '.', { url: account.url });
    let detail, initial = false, exact;
    if (values.resume) {
        detail = await getDraft(api, values.resume);
    } else {
        const { pluginId, version } = report;
        const query = new URLSearchParams({ pluginId, version });
        progress('Target ' + origin + ' · ' + profile.displayName + ' (' + profile.namespace + ') · ' + pluginId + ' ' + version);
        const ready = await api.json('GET', '/api/v1/developer/readiness?' + query);
        if (!ready?.ownedId) fail('plugin-id-not-owned', 'Use an ID under ' + profile.namespace + '. or ask OR3 to assign this ID.', { url: account.url });
        if (ready.versionPublished !== false) fail('version-published', 'Choose a new version and rebuild.', { nextCommand: 'or3-marketplace version <new-version>' });
        if (values.revise) {
            const base = await getDraft(api, values.revise);
            if (base.pluginId !== pluginId) fail('revision-plugin-mismatch', 'Use a revision of the same plugin.');
        }
        if (!profile.submissionEnabled) progress('You can prepare a draft while waiting for review access.');
        const candidate = await prepareCandidate({ ...parameters, report });
        exact = preview(candidate);
        if (values['expect-package'] && (values['expect-package'] !== exact.archiveSha256 ||
            values['expect-source'] !== exact.sourceArchiveSha256)) {
            fail('archives-changed', 'Files changed after confirmation. No uploads started. Review both archives again.');
        }
        progress('Your draft is private. Once published, anyone can download the source archive.');
        if (!values.json) inventory(exact);
        if (!values.yes) {
            if (!ask || !/^y(es)?$/i.test((await ask('Upload these files to ' + origin + ' as ' + profile.namespace + '? [y/N] ')).trim())) {
                return { ...exact, origin, namespace: profile.namespace, status: 'confirmation-required',
                    nextAction: 'review-files-and-authorize-upload', message: 'No files uploaded. After review use --yes --expect-package ' +
                        exact.archiveSha256 + ' --expect-source ' + exact.sourceArchiveSha256 + ' with the same destination.' };
            }
        }
        const outcome = await createDraft({
            api, origin, account: account.account, candidate, revisedFromId: values.revise, progress,
        });
        detail = outcome.detail;
        initial = !outcome.reused;
    }
    const url = draftUrl(origin, detail.id);
    try {
        if (detail.status === 'draft') {
            let changes = listing;
            if (ask && !values.yes && !values.resume) {
                progress('Your draft is saved at ' + url);
                changes = await completeListing({ ...detail.listing, ...listing }, report.requestedGrants, ask);
            }
            if (Object.keys(changes).length) {
                detail = await editListing({ api, detail, listing: changes, initial, ask,
                    expectedRevision: values.revision === undefined ? undefined : Number(values.revision) });
            }
            if (!values.draft && detail.status === 'draft' && !nonInteractive) auth.openBrowser(url);
            if (values.wait) progress('Waiting for a browser decision at ' + url);
            detail = await waitForConfirmation(api, detail, values);
        } else if (values.listing) {
            fail('submission-frozen', 'Use --revise with new files to update this submission.');
        }
        const result = submissionResult(detail, origin, profile);
        if (result.nextAction === 'edit-listing') {
            result.nextCommand = 'or3-marketplace apply --resume ' + result.id + ' --revision ' + result.listingRevision +
                ' --listing <file> --origin ' + origin;
        }
        if (result.nextAction === 'rebuild-package' || result.nextAction === 'recover-listing') {
            result.nextCommand = 'or3-marketplace apply . --revise ' + result.id + ' --origin ' + origin;
        }
        return { ...result, origin, namespace: profile.namespace, ...(exact ? { archiveSha256: exact.archiveSha256,
            sourceArchiveSha256: exact.sourceArchiveSha256, warnings: exact.warnings } : {}) };
    } catch (cause) {
        throw Object.assign(cause, { draftId: detail.id, draftUrl: url });
    }
}

function preview(candidate) {
    const { pluginId, profile, version, packageFiles, sourceFiles, archiveSha256, sourceArchiveSha256, source } = candidate;
    return { pluginId, version, profile, source, packageFiles, sourceFiles, archiveSha256, sourceArchiveSha256,
        warnings: candidate.warnings ?? [], exact: true };
}

export async function main(args) {
    const json = args.includes('--json');
    let rl, origin;
    try {
        if (args.includes('--help') || args.includes('-h') || !args.length) {
            process.stdout.write(json ? JSON.stringify({ status: 'help', help, version, defaultOrigin: DEFAULT_ORIGIN }) + '\n' : help);
            return;
        }
        if (args.includes('--version')) {
            process.stdout.write(json ? JSON.stringify({ status: 'version', version }) + '\n' : version + '\n');
            return;
        }
        const options = parseCommand(args);
        origin = options.origin;
        const ask = options.nonInteractive ? null : async message => {
            rl ??= createInterface({ input: process.stdin, output: process.stderr });
            return rl.question(message);
        };
        const result = await run(options, ask);
        if (result.status === 'confirmation-required' && !json) progress(result.message);
        render(result, json);
        if (['blocked', 'confirmation-required'].includes(result.status) ||
            (options.command === 'apply' && result.status === 'draft' && result.blockers?.length)) process.exitCode = 2;
    } catch (cause) {
        const { message, code, action, issues, draftId, draftUrl, listingRevision, nextCommand, url } = cause;
        render({ status: 'error', code: code || 'marketplace-error', message, action, issues, origin, draftId, draftUrl,
            listingRevision, url, nextCommand: cleanCommand(nextCommand, origin) }, json);
        process.exitCode = 1;
    } finally {
        rl?.close();
    }
}

if (import.meta.main) {
    if (process.env.OR3_MARKETPLACE_START_DIRECTORY) process.chdir(process.env.OR3_MARKETPLACE_START_DIRECTORY);
    await main(process.argv.slice(2));
}
