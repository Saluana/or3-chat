import { createApp } from 'vue';
import * as Vue from 'vue';
import {
    HOST_ESM_FACADE_IMPORTS,
    importMapPrecedesModuleScripts,
    type HostEsmFacadeEvidence,
} from '~~/shared/plugins/host-esm-facade';
import {
    publishTrustedHostUiEvidence,
    vueCompilerHelpersMatch,
} from '~~/shared/plugins/host-esm-facade-runtime';
import { isSameOrChildPath, useLockPageRuntimeConfig } from '~/core/lock-page/runtime';
import { ensureHostEsmAbi } from '~/plugins/00-host-esm-facade.client';
import { deferBootTask } from '~/utils/boot-session';

type FacadeModule = Record<string, unknown>;

async function compiledRenderMatchesHost(): Promise<boolean> {
    try {
        // Keep the compiled module external so its Vue import exercises the
        // host import map, using a same-origin asset allowed by production CSP.
        const url = '/_plugins/host-render-proof.mjs';
        const compiled = (await import(/* @vite-ignore */ url)) as {
            render: (ctx: { label: string }) => unknown;
        };
        const host = document.createElement('div');
        const app = createApp({
            render() {
                return compiled.render({ label: 'host-vue-proof' });
            },
        });
        app.mount(host);
        const matched = host.querySelector('#or3-host-abi-proof')?.textContent === 'host-vue-proof';
        app.unmount();
        return matched;
    } catch {
        return false;
    }
}

/**
 * Measure the live import map and publish the kill-gate decision for
 * ModuleV2Loader. The proof fetches the facades and mounts a probe app, so it
 * runs beside startup instead of before it: once a workspace or admin page
 * has painted and the browser is idle, or as soon as trusted plugin
 * activation asks for it through `$or3TrustedHostUiProof`. The sign-in page
 * never needs it. Until it settles the published decision stays unproven,
 * which keeps trusted UI gated.
 */
export default defineNuxtPlugin((nuxtApp) => {
    const config = useRuntimeConfig();
    if (config.public.authProvider === 'mac-remote' && config.public.admin?.pluginRuntimeV2Enabled !== true) return;
    // Runtime adapters are disabled in local-only builds. Development previews
    // still need the host proof even without a managed workspace session.
    if (config.public.ssrAuthEnabled !== true && config.public.pluginDevelopment !== true) return;
    let proof: Promise<void> | undefined;
    const prove = (): Promise<void> => proof ??= measureHostFacade().then(
        (evidence) => { publishTrustedHostUiEvidence(evidence); },
        () => {
            // An incomplete install or stale cache can leave a facade unavailable.
            // Keep trusted plugin UI gated while the rest of the workspace boots.
            publishTrustedHostUiEvidence(null);
        },
    );
    if (config.public.authProvider === 'mac-remote') return { provide: { or3TrustedHostUiProof: prove } };
    const lockRoute = useLockPageRuntimeConfig().route;
    const needsProof = (path: string) => config.public.ssrAuthEnabled !== true || !isSameOrChildPath(path, lockRoute);
    const router = useRouter();
    nuxtApp.hook('app:mounted', () => {
        if (needsProof(router.currentRoute.value.path)) {
            // Trusted activation asks for the proof directly; otherwise it
            // waits until the first paint no longer competes for the network.
            void deferBootTask(nuxtApp, 'host facade proof', prove);
            return;
        }
        const stop = router.afterEach((to) => {
            if (!needsProof(to.path)) return;
            stop();
            void prove();
        });
    });
    return { provide: { or3TrustedHostUiProof: prove } };
});

async function measureHostFacade(): Promise<HostEsmFacadeEvidence> {
    // The facades re-export the published host instances.
    const [Sdk] = await Promise.all([import('@or3/plugin-sdk'), ensureHostEsmAbi()]);
    const html = document.documentElement.innerHTML;
    const [vueFacade, sdkFacade, vueComponentRendering] = await Promise.all([
        import(/* @vite-ignore */ HOST_ESM_FACADE_IMPORTS.vue) as Promise<FacadeModule>,
        import(/* @vite-ignore */ HOST_ESM_FACADE_IMPORTS['@or3/plugin-sdk']) as Promise<FacadeModule>,
        compiledRenderMatchesHost(),
    ]);
    const hostVue = Vue as unknown as FacadeModule;
    return {
        generatedFacade: true,
        importMap: importMapPrecedesModuleScripts(html),
        vueSingletonIdentity:
            vueFacade.ref === Vue.ref &&
            vueFacade.h === Vue.h &&
            vueCompilerHelpersMatch(hostVue, vueFacade),
        sdkSingletonIdentity: sdkFacade.defineOr3Plugin === Sdk.defineOr3Plugin,
        vueReactivity: (() => {
            const count = (vueFacade.ref as typeof Vue.ref)(1);
            count.value = 2;
            return Vue.isRef(count) && count.value === 2;
        })(),
        vueComponentRendering,
        cspCompatible: true,
    };
}
