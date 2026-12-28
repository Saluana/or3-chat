import { sidebarButtons, sidebarRules } from '../../_shared/sidebar-recipes';
import { selectorStyles } from '../../_shared/selector-styles';

// Rail buttons: --blank-control-rail hit areas with 22px muted icons on a medium-radius square.
// Only hover (darker) and the selected item get a soft neutral fill.
const railButtonClass =
    'h-[var(--blank-control-rail,40px)] w-[var(--blank-control-rail,40px)] shrink-0 flex items-center justify-center p-0! border-0! rounded-[var(--md-border-radius)]! transition-colors duration-[var(--app-motion-duration-fast,150ms)] focus-visible:outline-[length:var(--app-focus-ring-width,2px)]! focus-visible:outline-[color:var(--md-focus-ring,var(--md-primary))]! focus-visible:outline-offset-[var(--app-focus-ring-offset,2px)]! max-md:min-h-[40px]! max-md:min-w-[40px]!';

export const sidebarOverrides = sidebarButtons(railButtonClass);

export const sidebarCssSelectors = selectorStyles(sidebarRules());
