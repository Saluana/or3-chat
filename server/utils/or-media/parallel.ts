// Start an independent read now, but surface its failure only at the
// original validation boundary. Earlier failures may skip the read entirely.
export function pendingRead<T>(read: Promise<T>) {
    void Promise.resolve(read).catch(() => {});
    return read;
}
