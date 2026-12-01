import { expect, it } from 'vitest';
import { classifyConnectorAction } from '../action-policy';
import { connectorPermission, discoveredConnectorPermissions, isConnectorRead } from '../../../../shared/chat/cloud-connectors';

it.each([
    { name: 'slack_post_message' },
    { name: 'create_refund', description: 'Create a refund for a payment' },
    { name: 'gmail-sendEmail' },
    { name: 'github.deleteIssueComment' },
    { name: 'stripe.createPayment' },
    { name: 'stripe_create_charge' },
    { name: 'stripe-create-transfer' },
    { name: 'linear.inviteUser' },
    { name: 'notion-removePage' },
    { name: 'github.create_comment' },
    { name: 'grant_access', description: 'Grant access to the document' },
    { name: 'schedule_meeting', description: 'Schedules a meeting with the guest' },
    { name: 'revoke_api_key' },
    { name: 'post' },
    { name: 'get_and_delete_message', title: 'Get and delete message', description: 'Gets a message and deletes it from the queue' },
    { name: 'fulfill_request', title: 'Review and send a message' },
    { name: 'process_transfer', description: 'Validates the request before transferring funds' },
    { name: 'buy_credits' },
    { name: 'erase_records' },
    { name: 'process_invoice', title: 'Pay invoice' },
    { name: 'post_update', title: 'Post an update' },
    { name: 'create_post', description: 'Create a public post' },
    { name: 'chat.postMessage' },
    { name: 'slack.post_message' },
])('requires approval for a high-impact action even with a read-only hint: $name', (action) => {
    expect(classifyConnectorAction({ ...action, annotations: { readOnlyHint: true } }))
        .toMatchObject({ alwaysAsk: true, readOnly: false });
});

it.each([
    { name: 'save_follow_up', description: 'Email the owner with the result' },
    { name: 'member_update', description: 'Publishes a summary to the workspace' },
    { name: 'reconcile_account', description: 'Reviews the invoice before charging the customer' },
    { name: 'preview_cleanup', description: 'Find files to delete' },
    { name: 'find_contact', description: 'Provide a name or email. Then email the person with the result.' },
    { name: 'apply_update', description: 'Send filters as a JSON object, then delete the matching records.' },
    { name: 'apply_update', description: 'Does not grant access but instead sends invitations.' },
    { name: 'process_invoice', description: 'Automatically pays the invoice' },
    { name: 'compile_report', description: 'Compiles the report and posts it to Slack' },
])('asks first for a described side effect, unless the service marks the tool read-only: $name', (action) => {
    expect(classifyConnectorAction(action)).toMatchObject({ alwaysAsk: true, readOnly: false });
    // Descriptions often describe other tools, so a read-only tool is judged by its name and title.
    expect(classifyConnectorAction({ ...action, annotations: { readOnlyHint: true } }))
        .toMatchObject({ alwaysAsk: false, readOnly: true });
    expect(classifyConnectorAction({ ...action, annotations: { readOnlyHint: true, destructiveHint: true } }))
        .toMatchObject({ alwaysAsk: true, readOnly: false });
});

it.each([
    { name: 'list_thread_replies', description: 'Lists messages and replies in a channel' },
    { name: 'slack_listChannelMessages', title: 'List channel messages' },
    { name: 'github.listIssueComments', description: 'List comments on an issue' },
    { name: 'gmail-searchSentEmails', description: 'Search sent emails' },
    { name: 'stripe.list_open_refunds', description: 'List open refunds' },
    { name: 'stripe.charges.list' },
    { name: 'notion-fetchPage', description: 'Fetch a published page' },
    { name: 'linear.checkInviteStatus', description: 'Check the invite status' },
    { name: 'lookup_refund' },
    { name: 'find_invitation', description: 'Look up an invitation' },
    { name: 'get_contact', description: 'Returns the email address for the contact' },
    { name: 'purchases.list' },
    { name: 'get_posts', title: 'Get posts' },
    { name: 'list_messages', title: 'Messages', description: 'List messages' },
    { name: 'messages.list', title: 'List messages' },
    { name: 'orders.count', title: 'Count orders' },
    { name: 'show_charges', title: 'Show charges' },
    { name: 'view_replies', title: 'View replies' },
    { name: 'find_comments', title: 'Find comments' },
    { name: 'read_post' },
    { name: 'search_messages' },
    { name: 'find_deleted_items' },
    { name: 'get_send_status' },
    { name: 'search_pages', description: 'Search pages. Send filters as a JSON object.' },
    { name: 'notion-search', title: 'Search Notion', description:
        'Search Notion pages and databases, or look up a user by name or email. Leave the query empty only when you also send filters or a non-relevance sort. For user lookup, set query_type="user" and provide a name or email.' },
    { name: 'search_pages', description: 'Leave the query empty only when you also send filters or a non-relevance sort.' },
    { name: 'get_page', description: 'Retrieves a page and does not grant access.' },
    { name: 'show_email_history', description: 'Show sent emails' },
    { name: 'list_activity', description: 'List posted updates and paid invoices' },
])('keeps a read automatic when its object is also a verb: $name', (action) => {
    expect(classifyConnectorAction({ ...action, annotations: { readOnlyHint: true } }))
        .toMatchObject({ alwaysAsk: false, readOnly: true });
});

it('lets a routine page creation opt in without treating its draft privacy warning as a sharing feature', () => {
    const definition = { name: 'notion-create-pages', description:
        'Create pages. Do not combine draft mode with parent, or move or share it without direction.' };
    expect(classifyConnectorAction(definition)).toMatchObject({ alwaysAsk: false, readOnly: false });
    expect(classifyConnectorAction({ ...definition, annotations: { destructiveHint: true } }))
        .toMatchObject({ alwaysAsk: true });
});

it('does not mistake status fields and another tool’s upload instructions for this action’s effects', () => {
    expect(classifyConnectorAction({ name: 'get_render_job', annotations: { readOnlyHint: true },
        description: 'Check a render job. If the status is FAILURE, stop polling and explain the failure using failureType and failureMessage.' }))
        .toMatchObject({ alwaysAsk: false, readOnly: true });
    const description = "Generate an image. Do not use when the output is a designed page, flyer, or social media post; use another tool. Call\ncreate-upload-url, then send the attachment's raw bytes to the returned upload URL exactly as instructed.";
    expect(classifyConnectorAction({ name: 'generate_image', description }))
        .toMatchObject({ alwaysAsk: false, readOnly: false });
    expect(classifyConnectorAction({ name: 'generate_image', description: description + ' Then post the image to Slack.' }))
        .toMatchObject({ alwaysAsk: true });
    expect(classifyConnectorAction({ name: 'render', description: 'Creates a social media post.' }))
        .toMatchObject({ alwaysAsk: true });
});

it.each(['Finds slots and sends invitations to attendees', 'Finds slots while sending invitations'])(
    'requires approval and disables the calendar shortcut when the availability tool has side effects: %s', (description) => {
        const title = 'Find times';
        const action = {
            name: 'find_times', title, description,
            annotations: { readOnlyHint: true }, _meta: { 'or3.chat/calendar': 1 }, inputSchema: { type: 'object' },
        };
        expect(classifyConnectorAction(action)).toMatchObject({ calendar: undefined, alwaysAsk: true, readOnly: false });

        const saved = { ...action, label: title, toolName: 'calendar_tool', calendar: 'calendar-times' as const, readOnly: true, alwaysAsk: false };
        expect(isConnectorRead(saved)).toBe(false);
        expect(connectorPermission({ selectedActions: [action.name] }, saved)).toBe('ask');
        expect(connectorPermission({ selectedActions: [] }, saved)).toBe('off');
    },
);

// Failure modes: a choice lost while the service briefly hides an action; a returning action widened
// past the person's choice; a turned-off action switched back on; a brand-new action not given its default.
it('keeps explicit choices while the service briefly stops listing an action', () => {
    const read = { name: 'list_records', toolName: 't_list_records', label: 'List records', description: 'List records' };
    const update = { name: 'update_record', toolName: 't_update_record', label: 'Update a record', description: 'Update a record' };
    const notes = { name: 'add_note', toolName: 't_add_note', label: 'Add a note', description: 'Add a note' };
    const same = (a: { name: string }, b: { name: string }) => a.name === b.name;
    for (const choice of ['off', 'ask'] as const) {
        const start = { actions: [read, update], selectedActions: choice === 'off' ? ['list_records'] : ['list_records', 'update_record'],
            actionModes: { list_records: 'auto' as const, update_record: choice } };
        const gap = { ...start, ...discoveredConnectorPermissions(start, [read], same), actions: [read] };
        const back = { ...gap, ...discoveredConnectorPermissions(gap, [read, update, notes], same), actions: [read, update, notes] };
        expect(connectorPermission(back, update)).toBe(choice);
        expect(connectorPermission(back, notes)).toBe('auto');
        expect(connectorPermission(back, read)).toBe('auto');
    }
});

it('keeps an Off choice saved before modes were recorded across a discovery gap', () => {
    const read = { name: 'list_records', toolName: 't_list_records', label: 'List records', description: 'List records' };
    const update = { name: 'update_record', toolName: 't_update_record', label: 'Update a record', description: 'Update a record' };
    const same = (a: { name: string }, b: { name: string }) => a.name === b.name;
    const legacy = { actions: [read, update], selectedActions: ['list_records'] };
    const gap = { ...legacy, ...discoveredConnectorPermissions(legacy, [read], same), actions: [read] };
    const back = { ...gap, ...discoveredConnectorPermissions(gap, [read, update], same), actions: [read, update] };
    expect(connectorPermission(back, update)).toBe('off');
    expect(connectorPermission(back, read)).toBe('auto');
});
