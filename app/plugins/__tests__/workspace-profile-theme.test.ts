import { nextTick, ref } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetWorkspaceProfileRegistryForTests,
  activeThemeProfileRecommendation,
  getWorkspaceProfile,
} from "~/core/workspace-profiles";

describe("theme workspace profile plugin lifecycle", () => {
  beforeEach(() => {
    __resetWorkspaceProfileRegistryForTests();
    activeThemeProfileRecommendation.value = null;
  });

  it("keeps installed-theme profiles available across theme switches and disposes on app teardown", async () => {
    const activeTheme = ref("theme-a");
    const definitions = {
      "theme-a": {
        workspaceProfiles: [
          {
            schemaVersion: 1 as const,
            id: "theme-a-profile",
            label: "Theme A profile",
          },
        ],
        recommendedWorkspaceProfileId: "theme-a-profile",
      },
      "theme-b": {
        workspaceProfiles: [
          {
            schemaVersion: 1 as const,
            id: "theme-b-profile",
            label: "Theme B profile",
          },
        ],
        recommendedWorkspaceProfileId: "theme-b-profile",
      },
    };
    const theme = {
      activeTheme,
      availableThemes: [{ name: "theme-a" }, { name: "theme-b" }],
      loadTheme: vi.fn(
        async (name: keyof typeof definitions) => definitions[name],
      ),
      getTheme: (name: keyof typeof definitions) => definitions[name],
    };
    const cleanups: Array<() => void> = [];
    const nuxtApp = {
      $theme: theme,
      payload: { data: {} },
      provide(key: string, value: unknown) {
        Object.assign(this, { [`$${key}`]: value });
      },
      vueApp: { onUnmount: (callback: () => void) => cleanups.push(callback) },
    };
    vi.stubGlobal("defineNuxtPlugin", (plugin: (app: typeof nuxtApp) => unknown) => plugin(nuxtApp));
    vi.doMock("~/composables/workspace-profiles/useWorkspaceProfiles", () => ({
      registerBuiltinWorkspaceProfiles: () => [],
      initializeWorkspaceProfilesRuntime() {
        expect(getWorkspaceProfile("theme-a-profile")).toBeDefined();
        return vi.fn();
      },
    }));
    vi.doMock("~/theme/_shared/theme-manifest.generated", () => ({
      GENERATED_THEME_METADATA: Object.entries(definitions).map(([name, bundle]) => ({
        name,
        ...bundle,
      })),
    }));
    await import("~/plugins/10.workspace-profiles.client");
    await import("~/plugins/92.workspace-profile-theme.client");
    await vi.waitFor(() => {
      expect(getWorkspaceProfile("theme-a-profile")).toBeDefined();
      expect(getWorkspaceProfile("theme-b-profile")).toBeDefined();
    });
    expect(activeThemeProfileRecommendation.value).toEqual({
      themeId: "theme-a",
      profileId: "theme-a-profile",
    });

    activeTheme.value = "theme-b";
    await nextTick();
    await vi.waitFor(() => {
      expect(activeThemeProfileRecommendation.value).toEqual({
        themeId: "theme-b",
        profileId: "theme-b-profile",
      });
    });
    expect(getWorkspaceProfile("theme-a-profile")).toBeDefined();

    expect(cleanups).toHaveLength(2);
    cleanups.forEach(cleanup => cleanup());
    vi.unstubAllGlobals();
    expect(getWorkspaceProfile("theme-a-profile")).toBeUndefined();
    expect(getWorkspaceProfile("theme-b-profile")).toBeUndefined();
    expect(activeThemeProfileRecommendation.value).toBeNull();
  });
});
