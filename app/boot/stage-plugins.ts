import type { Plugin } from 'nuxt/app';
// @ts-expect-error Nuxt generates this module at build time and does not type it.
import plugins from '#build/plugins';

export default plugins as Plugin[];
