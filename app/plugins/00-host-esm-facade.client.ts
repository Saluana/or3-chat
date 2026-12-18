import type * as Sdk from '@or3/plugin-sdk';
import * as Vue from 'vue';
import { deferBootTask, isSignedOutSsrBoot } from '~/utils/boot-session';

type Or3HostAbiGlobal = typeof globalThis & {
    __or3HostAbi?: {
        readonly vue: typeof Vue;
        readonly sdk: typeof Sdk;
    };
};

let published: Promise<void> | undefined;

/**
 * Publish the running app's Vue and SDK so trusted plugin modules share them.
 * Every path that imports a facade (the host proof, trusted plugin activation)
 * awaits this first, so startup never waits for the SDK.
 */
export function ensureHostEsmAbi(): Promise<void> {
    return published ??= import('@or3/plugin-sdk').then(
        (sdk) => {
            (globalThis as Or3HostAbiGlobal).__or3HostAbi = Object.freeze({ vue: Vue, sdk });
        },
        (error: unknown) => {
            published = undefined;
            throw error;
        },
    );
}

export default defineNuxtPlugin((nuxtApp) => {
    const config = useRuntimeConfig();
    if (config.public.ssrAuthEnabled !== true && config.public.pluginDevelopment !== true) return;
    // Nothing on the sign-in page imports a facade; signing in reloads the app.
    if (isSignedOutSsrBoot(nuxtApp)) return;
    void deferBootTask(nuxtApp, 'host plugin ABI', ensureHostEsmAbi);
});
