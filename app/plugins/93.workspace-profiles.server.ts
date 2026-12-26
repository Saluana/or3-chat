import {
  createWorkspaceProfileHydrationPayload,
  DEFAULT_WORKSPACE_PROFILE_INVENTORY,
  hydrateWorkspaceProfilePayload,
  readWorkspaceProfileSelectionCookie,
  selectWorkspaceProfileForBootstrap,
  setRequestResolvedWorkspaceProfile,
} from "~/core/workspace-profiles";
import { useOr3Config } from "~/composables/useOr3Config";
import { GENERATED_THEME_METADATA } from "~/theme/_shared/theme-manifest.generated";
import { useSessionContext } from "~/composables/auth/useSessionContext";

export default defineNuxtPlugin(async (nuxtApp) => {
  const config = useOr3Config();
  const runtimeConfig = useRuntimeConfig();
  const event = nuxtApp.ssrContext?.event;
  const cookieHeader = event?.node.req.headers.cookie;
  let workspaceId: string | null = null;
  if (
    event &&
    runtimeConfig.public.ssrAuthEnabled === true &&
    cookieHeader?.includes("or3_workspace_profile_v1=")
  ) {
    try {
      // Share the render's one session check (the `auth-session` fetch that
      // hydrates the client) instead of resolving the session a second time.
      const sessionState = useSessionContext({ autoLoad: false });
      if (sessionState.pending.value) {
        await sessionState.refresh({ dedupe: "defer" });
      }
      const session = sessionState.data.value?.session;
      workspaceId =
        session?.authenticated && session.workspace?.id
          ? session.workspace.id
          : null;
    } catch (error) {
      if (import.meta.dev) {
        console.warn(
          "[workspace-profiles] Could not resolve the SSR workspace",
          error,
        );
      }
    }
  }

  const selectedId = readWorkspaceProfileSelectionCookie(
    cookieHeader,
    workspaceId,
  );
  let profile = selectWorkspaceProfileForBootstrap({
    cookieHeader,
    workspaceId,
  });

  if (selectedId && profile.id !== selectedId) {
    const bundledProfiles = GENERATED_THEME_METADATA.flatMap(
      (entry) => entry.workspaceProfiles ?? [],
    );
    profile = selectWorkspaceProfileForBootstrap({
      cookieHeader,
      workspaceId,
      additionalProfiles: bundledProfiles,
    });
  }

  const payload = createWorkspaceProfileHydrationPayload(
    profile,
    DEFAULT_WORKSPACE_PROFILE_INVENTORY,
    {
      maxDesktopPanes: Math.max(1, Math.floor(config.ui.maxPanes)),
      mobilePolicy: "single-pane",
    },
  );
  nuxtApp.payload.data.__or3WorkspaceProfile = payload;
  setRequestResolvedWorkspaceProfile(
    nuxtApp,
    hydrateWorkspaceProfilePayload(payload),
  );
});
