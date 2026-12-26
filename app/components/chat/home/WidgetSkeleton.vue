<template>
    <!-- Reserves the widget's room at once but stays invisible for its first
         ~180ms (or3-loading-delay), so fast loads never flash a skeleton. The
         pulse runs on the bars, so it composes with the root's reveal. -->
    <div class="widget-skeleton or3-loading-delay" data-widget-loading="true" role="status">
        <span class="sr-only">Loading widget…</span>
        <i aria-hidden="true" /><i aria-hidden="true" /><i aria-hidden="true" />
    </div>
</template>

<style scoped>
.widget-skeleton {
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 10px;
    min-height: 88px;
    padding: 12px 16px;
    border-radius: var(--md-border-radius-medium, 12px);
    background: color-mix(in srgb, var(--md-surface-variant) 45%, transparent);
    pointer-events: none;
    overflow: hidden;
}
.widget-skeleton i {
    width: 82%;
    height: 8px;
    border-radius: 8px;
    background: var(--md-outline-variant);
}
.widget-skeleton i:first-of-type { width: 38%; height: 12px; }
.widget-skeleton i:last-child { width: 64%; }
@media (prefers-reduced-motion: no-preference) {
    .widget-skeleton i { animation: widget-pulse 1.4s ease-in-out infinite alternate; }
}
@keyframes widget-pulse { to { opacity: .45; } }
</style>
