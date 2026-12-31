import type { RemoteDirectory } from './directory';

/** Only the first-party hosted billing module may install an issuer. */
let active: RemoteDirectory | undefined;
export function installRemoteDirectory(directory: RemoteDirectory) {
    if (active) throw new Error('Remote directory already installed.');
    active = directory;
    return () => { if (directory === active) active = undefined; };
}
export const remoteDirectory = () => active;
