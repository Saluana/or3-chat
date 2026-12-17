import type { AcquisitionStatusView } from './contracts';

function workspacePreflightMessage(message: string | undefined): string | null {
    if (!message?.startsWith('Update blocked in these workspaces: ')) return null;
    const details = message.slice('Update blocked in these workspaces: '.length);
    const blocks = details.split(', ').slice(0, 10).map((item) => {
        const match = /^([a-zA-Z0-9_-]{1,128}) \((grant-review-stale|grant-review-unreviewed|setup-required|setup-blocked|setup-unavailable|state-migration-required|state-version-unreadable|rollback-migration-required)\)$/.exec(item);
        if (!match) return null;
        const [, id, code] = match;
        const action = code?.startsWith('grant-review')
            ? 'needs permission approval'
            : code?.startsWith('setup')
                ? 'needs plugin setup'
                : 'needs a state compatibility fix';
        return `${id} ${action}`;
    });
    return blocks.length > 0 && blocks.every(Boolean)
        ? `${blocks.join('; ')}. The current version remains selected.`
        : null;
}

/** Requests can fail before an operation exists (expired session, denied access). */
export function acquisitionRequestError(error: unknown): string {
    const response = error as { statusCode?: number; status?: number } | null;
    const status = response?.statusCode ?? response?.status;
    if (status === 401) return 'Your session expired. Sign in again, then reopen this plugin before retrying.';
    if (status === 403) return 'This action needs administrator access. Sign in to system administration and check the target workspace.';
    if (status === 422) return 'The server could not verify this installation. Reopen the plugin to check the latest Marketplace release and safety information. If it still fails, check the server logs before continuing.';
    if (status === 429) return 'Too many installation requests. Wait a moment before retrying.';
    return 'The server did not confirm this step. Reopen the plugin to check its status. If it happens again, check the server logs for the request time.';
}

/** User copy is derived from codes, never from arbitrary exception text. */
export function acquisitionFailureHelp(view: AcquisitionStatusView) {
    const code = view.failure?.code;
    switch (code) {
        case 'package-policy-mismatch':
            if (view.failure?.message.includes('unsupported-required-feature')) {
                return { title: 'This server lacks a required plugin feature', message: 'Update OR3 Chat to a build that supports this plugin, then reopen its installation.' };
            }
            if (view.failure?.message.includes('(compatibility)')) {
                return { title: 'This plugin version is incompatible with this site', message: 'Choose a compatible version or update OR3 Chat before trying again.' };
            }
            return { title: 'This site blocked the installation', message: 'Check the plugin’s permissions and site policy before trying again.' };
        case 'already-installed':
            return { title: 'This version is already installed', message: 'A second copy is not needed. Open Installed to manage activation in your workspace.' };
        case 'grant-review-required':
            return { title: 'Permission approval is needed', message: 'Review this release’s permissions in the target workspace, then start the installation again.' };
        case 'setup-required':
            return { title: 'Finish plugin setup', message: 'Save the required settings or connections, then continue this installation.' };
        case 'advisory-stale':
            return { title: 'Marketplace safety information changed', message: 'Finish other installations, then check this release again. The older safety information was rejected.' };
        case 'client-canary-pending':
            return { title: 'Browser verification is pending', message: 'Keep this tab open and retry the browser check. If it still fails, reload the page in a supported browser.' };
        case 'registry-unreachable':
        case 'download-failed':
        case 'download-url-expired':
        case 'library-unavailable':
            return { title: 'The download could not finish', message: 'Check your connection and the marketplace service, then retry when available.' };
        case 'storage-unavailable':
        case 'download-over-limit':
            return { title: 'The server cannot store this package', message: 'Check free space, write access to plugin storage and the package size limit.' };
        case 'link-expired':
        case 'coverage-required':
        case 'coverage-denied':
            return { title: 'Marketplace access needs attention', message: 'Open Library to reconnect your marketplace account or check access to this release.' };
        case 'package-verification-failed':
        case 'archive-digest-mismatch':
        case 'release-digest-mismatch':
        case 'release-metadata-invalid':
        case 'release-metadata-unsigned':
        case 'release-key-untrusted':
        case 'authority-mismatch':
        case 'advisory-unverified':
        case 'release-quarantined':
            return { title: 'Package safety checks did not pass', message: 'Do not bypass verification. Share the diagnostic report with the administrator or publisher so they can check the release.' };
        case 'pointer-conflict':
        case 'operation-conflict':
            return { title: 'The installation state changed', message: 'Check Installed for another completed installation or update before retrying.' };
        case 'workspace-preflight-blocked':
            return { title: 'A workspace blocked this update', message: workspacePreflightMessage(view.failure?.message) ?? 'An administrator must resolve the affected workspace before this shared update can proceed. The current version remains selected.' };
        case 'health-check-failed':
            return { title: 'The plugin could not start safely', message: 'Share the diagnostic report with the publisher. Check Installed for the currently active version.' };
        default:
            return { title: 'Installation needs attention', message: 'Reopen this plugin to check which steps finished. If it stops again, use the operation ID in diagnostics to find the failed step in server logs.' };
    }
}

export const browserCheckHelp = {
    'trusted-host-ui-abi-unproven': 'The admin console could not verify its plugin runtime. Check that the proxy serves host-vue.mjs, host-sdk.mjs and host-render-proof.mjs under /_plugins/. Reload the page and choose Finish adding.',
    'bootstrap-failed': 'The browser could not start the plugin runtime. Reload this page and resume the installation.',
    'client-import-failed': 'The browser could not load the plugin code. Check that the console serves plugin modules as JavaScript, then reload.',
    'client-setup-failed': 'The plugin failed during startup. Check its settings and share the diagnostics with its publisher if this continues.',
    'client-definition-invalid': 'The plugin did not register correctly. Choose a different release or contact the publisher.',
    'client-entry-digest-mismatch': 'The browser received different code from the verified release. Check proxy caching before retrying.',
    unavailable: 'The server could not issue a browser check. Reload the console and resume the installation.',
} as const;

/** Explicit allowlist: no exception message, URLs, tokens, user content or settings. */
export function acquisitionDiagnosticReport(
    view: AcquisitionStatusView,
    extra: {
        /** Observed runtime state, so support sees installed versus running. */
        readonly runtime?: {
            readonly state: string;
            readonly packageTreeSha256?: string | null;
            readonly workspaceId?: string | null;
            readonly degradedContributions?: readonly string[];
        };
        readonly activationTimedOut?: boolean;
        readonly browserCheck?: keyof typeof browserCheckHelp;
    } = {}
) {
    return JSON.stringify({
        reportVersion: 1,
        operationId: boundString(view.operationId),
        pluginId: boundString(view.pluginId),
        version: boundString(view.version),
        workspaceId: boundString(view.workspaceId),
        status: view.status,
        stage: view.stage,
        failureCode: view.failure?.code ?? null,
        browserCheck: extra.browserCheck,
        retryable: view.retryable,
        needsSetup: view.needsSetup,
        release: {
            releaseId: boundString(view.release.releaseId),
            archiveSha256: boundString(view.release.archiveSha256),
            packageTreeSha256: boundString(view.release.packageTreeSha256),
            manifestSha256: boundString(view.release.manifestSha256),
            authoritySha256: boundString(view.release.authoritySha256),
        },
        runtime: extra.runtime
            ? {
                  state: boundString(extra.runtime.state, 64),
                  packageTreeSha256: extra.runtime.packageTreeSha256
                      ? boundString(extra.runtime.packageTreeSha256)
                      : null,
                  workspaceId: extra.runtime.workspaceId
                      ? boundString(extra.runtime.workspaceId)
                      : null,
                  degradedContributions: (extra.runtime.degradedContributions ?? [])
                      .slice(0, 16)
                      .map((entry) => boundString(entry, 128)),
              }
            : null,
        activationTimedOut: extra.activationTimedOut ?? false,
        updatedAt: view.updatedAt,
    }, null, 2);
}

/** Diagnostic strings are bounded; over-long input is truncated, never dumped raw. */
export function boundString(value: string, maxLength = 256): string {
    return value.length > maxLength ? value.slice(0, maxLength) : value;
}
