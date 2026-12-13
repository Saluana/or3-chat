import { DEFAULT_ORIGIN } from './commands.mjs';

export const safe = input => String(input).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ');
export const progress = message => process.stderr.write(safe(message) + '\n');
const print = line => process.stdout.write(safe(line) + '\n');

export const help = [
    'OR3 Marketplace',
    '  or3-marketplace check [dir] [--github] [--listing file] [--prepare --out dir]',
    '  or3-marketplace login [--device] [--switch] [--no-browser]',
    '  or3-marketplace whoami | auth status | logout',
    '  or3-marketplace apply [dir] [--listing file] [--candidate dir] [--revise id]',
    '  or3-marketplace apply --resume id --listing file --revision n',
    '  or3-marketplace apply [dir] --trusted-package package.zip --source-archive source.zip',
    '  or3-marketplace status [submission-id | plugin-id] [--wait --timeout 180]',
    '  or3-marketplace link [dir]',
    '  or3-marketplace version <new-semver> [dir] [--write]',
    '  or3-marketplace skill install|status|uninstall --agent codex|claude',
    '',
    'Use --origin <https://...> to select a marketplace. Default is ' + DEFAULT_ORIGIN + '.',
    'Login uses your browser or a device code. Credentials use the system store or explicit --credential-store file.',
    'Use --json for one machine-readable result and --non-interactive to skip prompts.',
    'Use check --github to check GitHub package rules and match tracked files to Git before a run.',
    'For automated transfer, approve both digests from check --prepare --json with',
    '  --yes --expect-package <archiveSha256> --expect-source <sourceArchiveSha256>.',
    'Use --draft to keep the confirmation page closed.',
    'Use --wait to check for browser confirmation. Only the browser can submit a draft for review.',
    'Existing candidate-dir --source dir, --draft and --resume forms are supported.',
].join('\n') + '\n';

export function inventory(result, write = progress) {
    if (!result.issues) for (const issue of result.warnings ?? []) write('Warning · ' + issue.file + ' · ' + issue.message);
    if (result.exact) {
        write('Package · ' + result.archiveSha256);
        write('Source · ' + result.sourceArchiveSha256);
    }
    for (const [label, files] of [['Package', result.packageFiles], ['Source', result.sourceFiles]]) {
        if (!files) continue;
        write(label + ' · ' + files.length + ' files');
        for (const file of files) write('  ' + file.path + ' · ' + file.bytes + ' B');
    }
}

export function render(result, json) {
    if (json) {
        process.stdout.write(JSON.stringify(result) + '\n');
        return;
    }
    if (result.status === 'error') {
        progress(result.code + ' · ' + result.message);
        if (result.draftUrl) progress('Draft retained · ' + result.draftUrl);
        if (result.nextCommand) progress(result.nextCommand);
        if (result.url) progress(result.url);
        return;
    }
    if (result.status === 'signed-in') {
        const profile = result.profile;
        print('Signed in to ' + result.origin + ' as ' + (profile?.displayName || result.account || 'a marketplace user') +
            (result.session ? ' · terminal ' + result.session : ''));
        if (profile) print('Namespace ' + profile.namespace + ' · ' + profile.status + ' · review access ' +
            (profile.access || (profile.submissionEnabled ? 'enabled' : 'not enabled')));
        if (!profile) print('Create a developer profile to start preparing drafts.');
    } else if (result.status === 'signed-out') print('Signed out of ' + result.origin);
    else if (result.agent) print(result.agent + ' · skill ' + result.status + ' · ' + result.version + ' · ' + result.path);
    else if (result.files) {
        print(result.status + ' · ' + result.from + ' → ' + result.version);
        for (const file of result.files) print('  ' + file);
        if (result.next) print(result.next);
    } else if (result.id) {
        print((result.status === 'draft' ? 'Draft saved' : result.status === 'uploaded' ? 'Submitted for review' : result.status) +
            ' · ' + result.id + ' · listing revision ' + result.listingRevision);
        for (const item of result.blockers) print('  ' + item.message);
        for (const item of result.findings) print('  ' + item.rule + ' · ' + item.explanation + (item.suggestedFix ? ' · ' + item.suggestedFix : ''));
    } else if (result.issues) {
        print([result.pluginId, result.version, result.profile, result.status].filter(Boolean).join(' · '));
        for (const issue of [...result.issues, ...(result.warnings ?? []), ...(result.listing?.issues ?? [])]) {
            print('  ' + issue.file + ' · ' + issue.message);
        }
        for (const path of result.excludedFiles ?? []) print('  Excluded · ' + path);
        print(result.exact ? 'Frozen archive inventory' : 'Source and package inputs before building');
        inventory(result, print);
        print('Account, ID ownership and published versions are checked on apply. No upload was made.');
    } else if (result.status === 'not-linked') print('No submission found for ' + result.pluginId + '.');
    else if (result.status !== 'link') print(result.status);
    if (result.url) print(result.url);
    if (result.nextAction) print('Next · ' + result.nextAction.replaceAll('-', ' '));
    if (result.nextCommand) print(result.nextCommand);
    if (result.build) print('GitHub · ' + result.build.status + ' · ' + result.build.sha + ' · ' + result.build.logsUrl);
}
