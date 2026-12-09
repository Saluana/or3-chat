/**
 * Entry for the standalone setup wizard (`bun run setup`). It is built once by
 * shared/cloud/wizard/ui-build.ts and served by the wizard host, not by Nuxt.
 */
import { createApp } from 'vue';
import ui from '@nuxt/ui/vue-plugin';
import { NEUTRAL_THEME } from '~/theme/_shared/neutral-theme';
import { generateThemeCssVariables } from '~/theme/_shared/generate-css-variables';
import WizardApp from './WizardApp.vue';
import './wizard.css';

// The app's theme runtime is not loaded here; apply the neutral (Blank) tokens directly.
const themeStyle = document.createElement('style');
themeStyle.textContent = generateThemeCssVariables(NEUTRAL_THEME);
document.head.append(themeStyle);

createApp(WizardApp).use(ui).mount('#app');
