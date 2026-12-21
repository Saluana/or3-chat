type Stopper = () => Promise<void> | void;
let stopper: Stopper | undefined;

export function registerPortableRuntimeStopper(stop: Stopper) {
    stopper = stop;
    return () => {
        if (stopper === stop) stopper = undefined;
    };
}

export async function stopActivePortableRuntime(): Promise<void> {
    await stopper?.();
}
