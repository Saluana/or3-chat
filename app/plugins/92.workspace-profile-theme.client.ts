import type { ThemePlugin } from "~/theme/_shared/types";
import { activeThemeProfileRecommendation } from "~/core/workspace-profiles/theme-packaging";

export default defineNuxtPlugin((nuxtApp) => {
  const theme = nuxtApp.$theme as ThemePlugin | undefined;
  if (!theme) return;
  const recommendations = nuxtApp.$themeProfileRecommendations as ReadonlyMap<string, string | null>;
  let disposed = false;
  const syncRecommendation = (themeId: string) => {
    const recommendation = recommendations.get(themeId);
    activeThemeProfileRecommendation.value = recommendation
      ? { themeId, profileId: recommendation }
      : null;
  };
  const stop = watch(() => theme.activeTheme.value, syncRecommendation, { immediate: true });

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    stop();
    activeThemeProfileRecommendation.value = null;
  };
  nuxtApp.vueApp.onUnmount(cleanup);
  if (import.meta.hot) {
    import.meta.hot.dispose(cleanup);
  }
});
