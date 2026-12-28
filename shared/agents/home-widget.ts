/** The Agents widget in a published start screen. It says only that the widget is there, never whose agents. */
export const AGENTS_WIDGET = { pluginId: 'or3-agents', id: 'agents' } as const;
export const SINGLE_AGENT_WIDGET = { pluginId: AGENTS_WIDGET.pluginId, id: 'single-agent' } as const;
/** Set while this browser shows the widget, so the server already knows whether to keep its place on Home. */
export const SHOWN_COOKIE = 'or3-agents-home';
