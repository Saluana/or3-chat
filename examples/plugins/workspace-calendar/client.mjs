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

function monthEvents(selected, captures) {
    const month = dateKey(selected).slice(0, 7);
    return [
        { date: month + '-08', title: 'Team planning', time: '09:00' },
        { date: month + '-18', title: 'Project review', time: '14:00' },
        ...captures.filter(item => item.date.startsWith(month + '-')),
    ].sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time));
}

function viewFor(state, captures, pane) {
    const { day, compact } = state;
    const month = day.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    const events = monthEvents(day, captures);
    const nodes = [ui.heading(month), ui.row(
        ui.button('previous', 'Previous month', 'previous'),
        ui.button('today', 'Today', 'today'), ui.button('next', 'Next month', 'next'),
    )];
    if (compact) {
        const days = new Set(events.map(event => event.date));
        for (const date of days) {
            nodes.push(ui.button('day-' + date, selectedDate(date).toLocaleDateString(undefined, {
                month: 'short', day: 'numeric',
            }) + ' · ' + events.filter(event => event.date === date).map(event => event.title).join(', '), 'select:' + date));
        }
    } else {
        const first = new Date(day.getFullYear(), day.getMonth(), 1, 12);
        const last = new Date(day.getFullYear(), day.getMonth() + 1, 0, 12).getDate();
        const offset = (first.getDay() + 6) % 7;
        const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
        for (let start = 1 - offset; start <= last; start += 7) {
            nodes.push(ui.row(...weekdays.map((weekday, index) => {
                const num = start + index;
                if (num < 1 || num > last) return ui.text('·');
                const key = dateKey(new Date(day.getFullYear(), day.getMonth(), num, 12));
                return ui.button('day-' + key, weekday + ' ' + num, 'select:' + key,
                    { variant: num === day.getDate() ? 'primary' : 'secondary' });
            })));
        }
    }
    nodes.push(ui.heading(day.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' }), { level: 3 }));
    const dailyEvents = events.filter(event => event.date === dateKey(day));
    nodes.push(dailyEvents.length
        ? ui.list(dailyEvents.map(event => ({ label: event.title, description: event.time })))
        : ui.text('No events on this day.'));
    if (!pane) nodes.push(ui.button('open', 'Open calendar', 'chat-home.open-pane:' + dateKey(day)));
    return { title: 'Calendar', nodes };
}

export default createPortablePlugin(defineOr3Plugin({
    manifest,
    async setup(context) {
        const views = new Map();
        const pane = { day: new Date(), compact: false };
        const response = await context.media.listCaptures({ limit: 20 });
        if (!response.ok) throw new Error('Could not read your saved meeting recordings.');
        const captures = response.value.map(capture => {
            const day = new Date(capture.createdAt);
            return { date: dateKey(day), title: capture.name, time: day.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) };
        });
        const render = (state, id) => context.render(viewFor(state, captures, !id), id);
        context.onRequest('runtime.chat-home-widget', ({ phase, viewId, width, settings }) => {
            if (phase === 'unmount') { views.delete(viewId); return { ok: true }; }
            if (phase === 'action') return { openPane: true };
            const state = views.get(viewId) ?? { day: new Date() };
            state.compact = settings?.display === 'agenda' || (settings?.display !== 'month' && width === 'compact');
            views.set(viewId, state);
            render(state, viewId);
            return { ok: true };
        });
        context.onRequest('runtime.ui-event', ({ action, viewId }) => {
            const state = viewId ? views.get(viewId) : pane;
            if (!state || typeof action !== 'string') return { ok: false };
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
