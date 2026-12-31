/** Render the agent actions only while open. The browser journey covers the portalled surface. */
export const agentPopoverStub = {
    props: ['open'],
    emits: ['update:open'],
    template: `<div>
        <span @click="$emit('update:open', !open)"><slot /></span>
        <slot v-if="open" name="content" />
    </div>`,
};
