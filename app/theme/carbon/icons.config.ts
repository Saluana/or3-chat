import { carbonIcons } from '../_shared/carbon-icons';
import type { IconMap } from '../_shared/icon-registry';

/**
 * Carbon Design System icons (@carbon/icons, served by the Iconify `carbon`
 * collection). Carbon glyphs are drawn on a 32-unit grid with a single stroke
 * weight and are used at 16px (dense UI) or 20px (UI shell). Filled variants
 * mark selected or emphasized states, matching Carbon usage guidance.
 */
export default {
    ...carbonIcons,
    // Shell & Navigation
    'shell.pane.add': 'carbon:split-screen',
    'shell.expand': 'carbon:folder-open',

    // Chat Interface
    'chat.send': 'carbon:send',
    'chat.stop': 'carbon:stop-filled-alt',
    'chat.attach': 'carbon:attachment',
    'chat.system_prompt': 'carbon:document',
    'chat.variant.off': 'carbon:subtract',
    'chat.variant.online': 'carbon:earth',
    'chat.variant.nitro': 'carbon:flash',
    'chat.variant.floor': 'carbon:currency-dollar',
    'chat.scrollToBottom': 'carbon:arrow-down',
    'chat.message.continue': 'carbon:chat-launch',

    // Chat Messages
    'chat.message.usage': 'carbon:analytics',

    // Tool Indicators
    'chat.tool.loader': 'carbon:circle-dash',

    // Sidebar
    'sidebar.new_chat': 'carbon:add-comment',
    'sidebar.new_folder': 'carbon:folder-add',
    'sidebar.new_note': 'carbon:document-add',
    'sidebar.settings': 'carbon:settings',
    'sidebar.user': 'carbon:user-avatar',
    'sidebar.credits': 'carbon:wallet',
    'sidebar.page.messages': 'carbon:forum',
    'sidebar.page.default': 'carbon:apps',

    // Common UI
    'ui.open_tab': 'carbon:launch',
    'ui.open_pane': 'carbon:split-screen',
    'ui.loading': 'carbon:circle-dash',
    'ui.sort': 'carbon:arrows-vertical',
    'ui.unknown': 'carbon:help',
    'ui.chart': 'carbon:chart-line',
    'ui.arrow.left': 'carbon:arrow-left',
    'ui.dino': 'carbon:debug',
    'ui.fullscreen': 'carbon:maximize',
    'ui.open-external': 'carbon:launch',

    // Connectors
    'connectors.connector': 'carbon:plug',
    'connectors.disconnect': 'carbon:unlink',
    'connectors.test': 'carbon:play',
    'connectors.key': 'carbon:password',
    'connectors.send': 'carbon:send',
    'connectors.file': 'carbon:document',
    'connectors.file.missing': 'carbon:document-unknown',
    'connectors.code': 'carbon:code',
    'connectors.calendar.add': 'carbon:calendar-add',
    'connectors.calendar.unavailable': 'carbon:calendar',
    'connectors.alert': 'carbon:warning',
    'connectors.success': 'carbon:checkmark-outline',
    'connectors.failed': 'carbon:error',
    'connectors.skipped': 'carbon:subtract-alt',
    'ui.notes': 'carbon:notebook',
    'ui.notes.multiple': 'carbon:notebook-reference',
    'ui.checkbox.on': 'carbon:checkbox-checked-filled',
    'ui.sparkles': 'carbon:magic-wand',
    'ui.list.checks': 'carbon:list-checked',
    'ui.tasklist': 'carbon:task',

    // Dashboard
    'dashboard.plugins': 'carbon:plug',
    'dashboard.backup': 'carbon:data-backup',
    'dashboard.restore': 'carbon:restart',
    'dashboard.workspaces': 'carbon:group',
    'dashboard.workspaces.manage': 'carbon:edit',
    'dashboard.workspaces.backup': 'carbon:upload',

    // Command Palette
    'palette.search': 'carbon:search',
    'palette.command': 'carbon:terminal',
    'palette.chat': 'carbon:chat',
    'palette.document': 'carbon:document',
    'palette.project': 'carbon:folder',
    'palette.prompt': 'carbon:document',
    'palette.workflow': 'carbon:flow',
    'palette.image': 'carbon:image',
    'palette.setting': 'carbon:settings-adjust',
    'palette.dashboard': 'carbon:dashboard',
    'palette.recent': 'carbon:recently-viewed',
    'palette.result': 'carbon:chevron-right',
    'palette.new-pane': 'carbon:split-screen',

    // Documents / Editor
    'editor.document': 'carbon:document',
    'editor.search': 'carbon:search',
    'editor.inspector': 'carbon:open-panel-right',
    'editor.more': 'carbon:overflow-menu-horizontal',
    'editor.close': 'carbon:close',
    'editor.previous': 'carbon:chevron-up',
    'editor.next': 'carbon:chevron-down',
    'editor.ai': 'carbon:magic-wand',
    'editor.selection': 'carbon:text-selection',
    'editor.outline': 'carbon:list',
    'editor.history': 'carbon:recently-viewed',
    'editor.info': 'carbon:information',
    'editor.plugin': 'carbon:plug',
    'editor.settings': 'carbon:settings-adjust',
    'editor.send': 'carbon:send',
    'editor.stop': 'carbon:stop-filled-alt',
    // @carbon/icons has a single unnumbered `heading` glyph; numbered H1/H2/H3
    // Workflow Status
    'workflow.status.running': 'carbon:in-progress',
    'workflow.status.completed': 'carbon:checkmark-filled',
    'workflow.status.error': 'carbon:error-filled',
    'workflow.status.cancelled': 'carbon:close-filled',
    'workflow.status.stopped': 'carbon:pause-filled',
    'workflow.status.pending': 'carbon:pending',

    // Notifications
    'notification.message': 'carbon:chat',

    // External Agents
    'external-agent.bot': 'carbon:bot',
    'external-agent.connect': 'carbon:plug',
    'external-agent.disconnect': 'carbon:close-outline',
    'external-agent.key': 'carbon:password',
    'external-agent.install': 'carbon:download',
    'external-agent.package': 'carbon:box',
    'external-agent.server': 'carbon:server-dns',
    'external-agent.server.off': 'carbon:cloud-offline',
    'external-agent.network': 'carbon:network-3',
    'external-agent.tag': 'carbon:tag',
    'external-agent.link': 'carbon:link',
    'external-agent.link.off': 'carbon:unlink',
    'external-agent.search.empty': 'carbon:search',
    'external-agent.file': 'carbon:document-blank',
    'external-agent.file.text': 'carbon:document',
    'external-agent.file.audio': 'carbon:document-audio',
    'external-agent.file.video': 'carbon:document-video',
    'external-agent.file.pdf': 'carbon:document-pdf',
    'external-agent.file.diff': 'carbon:compare',
    'external-agent.drop': 'carbon:document-export',
    'external-agent.shield.alert': 'carbon:security-services',
    'external-agent.shield.check': 'carbon:security',

    // Model Catalog
    'catalog.all': 'carbon:apps',
    'catalog.star': 'carbon:star',
    'catalog.star.filled': 'carbon:star-filled',
    'catalog.filter': 'carbon:filter',
    'catalog.sort': 'carbon:arrows-vertical',
    'catalog.text': 'carbon:text-font',
    'catalog.vision': 'carbon:view',
    'catalog.tools': 'carbon:tool-kit',
    'catalog.reasoning': 'carbon:watson-machine-learning',
    'catalog.json': 'carbon:json',
    'catalog.embedding': 'carbon:chart-network',
    'catalog.context': 'carbon:data-base',
    'catalog.image': 'carbon:image',
    'catalog.coin': 'carbon:currency-dollar',
    'catalog.calendar': 'carbon:calendar',
    'catalog.info': 'carbon:information',
    'catalog.external': 'carbon:launch',
    'catalog.back': 'carbon:arrow-left',
    'catalog.sparkles': 'carbon:magic-wand',
    'catalog.category': 'carbon:category',
    'catalog.building': 'carbon:building',
} satisfies IconMap;
