import { GENERATED_THEME_METADATA } from '~/theme/_shared/theme-manifest.generated';
import { registerThemeWorkspaceProfiles } from '~/core/workspace-profiles/theme-packaging';
import {
  initializeWorkspaceProfilesRuntime,
  registerBuiltinWorkspaceProfiles,
  seedWorkspaceProfileRuntime,
} from "~/composables/workspace-profiles/useWorkspaceProfiles";
import {
  hydrateWorkspaceProfilePayload,
  setResolvedWorkspaceProfile,
} from "~/core/workspace-profiles";

export default defineNuxtPlugin((nuxtApp) => {
  const hydrationPayload = nuxtApp.payload.data.__or3WorkspaceProfile;
  if (hydrationPayload) {
    try {
      const hydrated = hydrateWorkspaceProfilePayload(hydrationPayload);
      setResolvedWorkspaceProfile(hydrated);
      seedWorkspaceProfileRuntime(hydrated.id);
    } catch (error) {
      if (import.meta.dev) {
        console.warn(
          "[workspace-profiles] Ignoring invalid hydration payload",
          error,
        );
      }
    }
  }
  const root = globalThis as typeof globalThis & {
    __or3BuiltinWorkspaceProfileHandles?: ReturnType<
      typeof registerBuiltinWorkspaceProfiles
    >;
  };
  for (const handle of root.__or3BuiltinWorkspaceProfileHandles ?? []) {
    handle.dispose();
  }
  const handles = registerBuiltinWorkspaceProfiles();
  root.__or3BuiltinWorkspaceProfileHandles = handles;
  const registrations = new Map<
    string,
    ReturnType<typeof registerThemeWorkspaceProfiles>
  >();

  // Profiles are validated build metadata, independent of full theme loading.
  // Register all choices before the saved selection resolves on the client.
  for (const metadata of GENERATED_THEME_METADATA) {
    try {
      registrations.set(metadata.name, registerThemeWorkspaceProfiles(
        metadata.name, metadata, { publishRecommendation: false },
      ));
    } catch (error) {
      console.error('[workspace-profiles] Theme profiles were rejected', error);
    }
  }
  nuxtApp.provide("themeProfileRecommendations", new Map(
    [...registrations].map(([name, registration]) => [name, registration.recommendedProfileId] as const),
  ));
  const disposeRuntime = initializeWorkspaceProfilesRuntime();

  let disposed = false;
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    disposeRuntime();
    for (const registration of [...registrations.values()].reverse()) registration.dispose();
    for (const handle of handles) handle.dispose();
    if (root.__or3BuiltinWorkspaceProfileHandles === handles) {
      delete root.__or3BuiltinWorkspaceProfileHandles;
    }
  };
  nuxtApp.vueApp.onUnmount(cleanup);
  if (import.meta.hot) {
    import.meta.hot.dispose(cleanup);
  }
});
