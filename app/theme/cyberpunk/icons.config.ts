import { carbonIcons } from '../_shared/carbon-icons';
import type { IconMap } from '../_shared/icon-registry';

export default {
    ...carbonIcons,
    // Shell & Navigation — carbon icons for clean techy feel
    'shell.pane.add': 'carbon:add',
    'shell.expand': 'carbon:folder',

    // Chat Interface
    'chat.send': 'carbon:send-alt',
    'chat.stop': 'carbon:stop-filled',
    'chat.attach': 'carbon:add',
    'chat.system_prompt': 'carbon:script',
    'chat.message.continue': 'carbon:continue',

    // Tool Indicators
    'chat.tool.loader': 'carbon:renew',

    // Sidebar
    'sidebar.new_chat': 'carbon:chat',
    'sidebar.new_folder': 'carbon:folder',
    'sidebar.new_note': 'carbon:document',
    'sidebar.settings': 'carbon:settings-adjust',
    'sidebar.user': 'carbon:user',
    'sidebar.credits': 'carbon:finance',
    'sidebar.page.messages': 'carbon:chat',
    'sidebar.page.default': 'carbon:grid',

    // Common UI
    'ui.loading': 'carbon:renew',
    'ui.sort': 'carbon:sort-ascending',
    'ui.unknown': 'carbon:warning-alt',
    'ui.chart': 'carbon:chart-bar',
    'ui.dino': 'carbon:game-console',
    'ui.fullscreen': 'carbon:fit-to-screen',
    'ui.notes': 'carbon:document',
    'ui.notes.multiple': 'carbon:document-multiple-01',
    'ui.checkbox.on': 'carbon:checkbox-checked',
    'ui.sparkles': 'carbon:watson',
    'ui.list.checks': 'carbon:list',

    // Dashboard
    'dashboard.plugins': 'carbon:flash',
    'dashboard.backup': 'carbon:export',
    'dashboard.restore': 'carbon:document-import',

    // Workflow Status
    'workflow.status.running': 'carbon:renew',
    'workflow.status.completed': 'carbon:checkmark',
    'workflow.status.error': 'carbon:close',
    'workflow.status.stopped': 'carbon:pause',
    'workflow.status.pending': 'carbon:time',

    // Notifications
    'notification.message': 'carbon:email',
} satisfies IconMap;
