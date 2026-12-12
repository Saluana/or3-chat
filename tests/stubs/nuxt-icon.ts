// Nuxt UI's visual icon entry needs generated Nuxt modules. Keep the real
// name resolver and theme bindings in Vitest, but skip loading SVG assets.
import { defineComponent, h } from 'vue';

export default defineComponent({
    name: 'NuxtIcon',
    props: { name: String },
    setup: props => () => h('span', { 'data-icon': props.name, 'aria-hidden': 'true' }),
});
