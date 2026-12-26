import { createPortablePlugin, defineOr3Plugin, ui } from '@or3/plugin-sdk';
import manifest from './or3.manifest.json';

// Use local calendar days throughout, including near UTC midnight.
function dateKey(date) {
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'),
        String(date.getDate()).padStart(2, '0')].join('-');
}

function selectedDate(key) {
    if (typeof key !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return null;
    const day = new Date(key + 'T12:00:00');
    return dateKey(day) === key ? day : null;
}

function monthEvents(selected, entries) {
    const month = dateKey(selected).slice(0, 7);
    return [
        { date: month + '-08', title: 'Team planning', time: '09:00' },
        { date: month + '-18', title: 'Project review', time: '14:00' },
        ...entries.filter(item => item.date.startsWith(month + '-')),
    ].sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time));
}

function viewFor(state, entries, pane) {
    const { day, compact } = state;
    const selectedKey = dateKey(day);
    const month = day.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    const events = monthEvents(day, entries);
    const shortDate = date => selectedDate(date).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    const eventItem = (event, index, withDate) => ui.item({
        id: 'event-' + index, label: event.title, meta: event.time, action: 'select:' + event.date,
        selected: event.date === selectedKey, ...(withDate ? { description: shortDate(event.date) } : {}),
    });
    const nodes = [
        ui.heading(month, { meta: events.length === 1 ? '1 event' : events.length + ' events' }),
        ui.row(
            ui.button('previous', 'Previous month', 'previous', { icon: 'chevron-left', iconOnly: true }),
            ui.button('today', 'Today', 'today'),
            ui.button('next', 'Next month', 'next', { icon: 'chevron-right', iconOnly: true }),
        ),
    ];
    if (compact) {
        nodes.push(...(events.length
            ? events.map((event, index) => eventItem(event, index, true))
            : [ui.text('Nothing scheduled this month.')]));
        // Name the day "Open calendar" will open.
        nodes.push(ui.heading(day.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' }), { level: 3 }));
    } else {
        const first = new Date(day.getFullYear(), day.getMonth(), 1, 12);
        const last = new Date(day.getFullYear(), day.getMonth() + 1, 0, 12).getDate();
        const offset = (first.getDay() + 6) % 7;
        const busy = new Set(events.map(event => event.date));
        const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
        const calendarRow = children => ({ type: 'stack', direction: 'row', gridColumns: 7, children });
        nodes.push(calendarRow(weekdays.map(weekday => ui.text(weekday))));
        for (let start = 1 - offset; start <= last; start += 7) {
            nodes.push(calendarRow(weekdays.map((_, index) => {
                const num = start + index;
                if (num < 1 || num > last) return ui.text('');
                const key = dateKey(new Date(day.getFullYear(), day.getMonth(), num, 12));
                const hasEvent = busy.has(key);
                const variant = key === selectedKey ? 'primary' : hasEvent ? 'secondary' : undefined;
                const id = 'or3.calendar-day:' + (hasEvent ? 'event:' : '') + key;
                return ui.button(id, String(num), 'select:' + key, variant ? { variant } : {});
            })));
        }
        const dailyEvents = events.filter(event => event.date === selectedKey);
        nodes.push(ui.heading(day.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' }), { level: 3 }));
        nodes.push(...(dailyEvents.length
            ? dailyEvents.map((event, index) => eventItem(event, index, false))
            : [ui.text('Nothing scheduled.')]));
    }
    if (pane) {
        nodes.push(ui.form('session-event', [
            ui.textField('title', 'Event title for this session', { value: '' }),
            ui.button('add', 'Add to selected day', 'add-event', { submit: true }),
        ]));
    } else nodes.push(ui.button('open', 'Open calendar', 'chat-home.open-pane:' + selectedKey));
    return { title: !pane && compact ? 'Agenda' : 'Calendar', nodes };
}

export default createPortablePlugin(defineOr3Plugin({
    manifest,
    async setup(context) {
        const views = new Map();
        const pane = { day: new Date(), compact: false };
        const response = await context.media.listCaptures({ limit: 20 });
        // Read-only canaries and members without capture access still see shared dates.
        const entries = (response.ok ? response.value : []).map(capture => {
            const day = new Date(capture.createdAt);
            return { date: dateKey(day), title: capture.name, time: day.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) };
        });
        const render = (state, id) => context.render(viewFor(state, entries, !id), id);
        context.onRequest('runtime.chat-home-widget', ({ phase, viewId, width, settings }) => {
            if (phase === 'unmount') { views.delete(viewId); return { ok: true }; }
            if (phase === 'action') return { openPane: true };
            const state = views.get(viewId) ?? { day: new Date() };
            state.compact = settings?.display === 'agenda' || (settings?.display !== 'month' && width === 'compact');
            views.set(viewId, state);
            render(state, viewId);
            return { ok: true };
        });
        context.onRequest('runtime.ui-event', ({ action, viewId, values }) => {
            const state = viewId ? views.get(viewId) : pane;
            if (!state || typeof action !== 'string') return { ok: false };
            if (!viewId && action === 'add-event') {
                const title = typeof values?.title === 'string' ? values.title.trim().slice(0, 120) : '';
                if (!title || entries.length >= 100) return { ok: false };
                entries.push({ date: dateKey(state.day), title, time: 'All day' });
                for (const [id, mounted] of views) render(mounted, id);
                render(pane);
                return { ok: true, fieldValues: { title: '' } };
            }
            if (action === 'previous' || action === 'next') {
                state.day = new Date(state.day.getFullYear(), state.day.getMonth() + (action === 'next' ? 1 : -1), 1, 12);
            } else if (action === 'today') state.day = new Date();
            else if (action.startsWith('select:')) {
                const day = selectedDate(action.slice(7));
                if (!day) return { ok: false };
                state.day = day;
            } else if (viewId && action === 'chat-home.open-pane:' + dateKey(state.day)) {
                pane.day = new Date(state.day);
                render(pane);
                return { ok: true };
            } else return { ok: false };
            render(state, viewId);
            return { ok: true };
        });
        render(pane);
    },
}));
