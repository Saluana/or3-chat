/** A folder dialog on this computer. A web page cannot name a folder that can be trusted. */

import { spawn } from 'node:child_process';

import { findExecutable } from '../catalog/executables.ts';

const TITLE = 'Choose the folder this agent works in';

/** Fixed text. The starting folder is passed as an argument, never as script. */
const CHOOSE_FOLDER = [
    'on run argv',
    'tell me to activate',
    `set startIn to POSIX file (item 1 of argv)`,
    'try',
    `return POSIX path of (choose folder with prompt "${TITLE}" default location startIn)`,
    'on error number errorNumber',
    'if errorNumber is -128 then error number -128',
    `return POSIX path of (choose folder with prompt "${TITLE}")`,
    'end try',
    'end run',
];

function dialogCommand(startIn: string, pathValue: string): { command: string; args: string[] } | undefined {
    if (process.platform === 'darwin') {
        return { command: '/usr/bin/osascript', args: [...CHOOSE_FOLDER.flatMap((line) => ['-e', line]), startIn] };
    }
    if (process.platform !== 'linux' || !(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) return undefined;
    const zenity = findExecutable('zenity', pathValue);
    if (zenity) return { command: zenity, args: ['--file-selection', '--directory', `--title=${TITLE}`, `--filename=${startIn}/`] };
    const kdialog = findExecutable('kdialog', pathValue);
    return kdialog ? { command: kdialog, args: ['--title', TITLE, '--getexistingdirectory', startIn] } : undefined;
}

/** The picked path, or undefined when the dialog was cancelled. Throws `folder_dialog_unavailable`. */
export async function showFolderDialog(
    startIn: string,
    signal: AbortSignal,
    dialog = dialogCommand(startIn, process.env.PATH ?? ''),
): Promise<string | undefined> {
    if (!dialog) throw new Error('folder_dialog_unavailable');
    const child = spawn(dialog.command, dialog.args, { stdio: ['ignore', 'pipe', 'pipe'], signal });
    let output = '';
    let problem = '';
    child.stdout.setEncoding('utf8').on('data', (text: string) => (output += text));
    child.stderr.setEncoding('utf8').on('data', (text: string) => (problem = (problem + text).slice(-2_000)));
    const code = await new Promise<number | null>((resolve) => {
        child.once('error', () => resolve(null));
        child.once('close', resolve);
    });
    if (signal.aborted) return undefined;
    const picked = output.replace(/\r?\n$/, '');
    if (code === 0 && picked) return picked;
    // Cancelling exits with 1, like a dialog that could not open. Only the second one explains itself.
    const cancelled = code === 1 && (process.platform === 'darwin' ? problem.includes('-128') : !/display|cannot open/i.test(problem));
    if (cancelled) return undefined;
    throw new Error('folder_dialog_unavailable');
}
