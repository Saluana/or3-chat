// Studio's four-second clip has a pair of quick taps followed by one separate
// strike. Use just that final strike, from one raised-head pose to the next.
const rest = 3.38;
const contact = 2.77;
const approach = 1.64;
const recovery = 1.22;
function ease(t) {
    const u = Math.min(1, Math.max(0, t));
    return u * u * (3 - 2 * u);
}

export function homeMotion(bird, phase) {
    const period = 30 + 30 * phase;
    const eyes = bird.root.getObjectsByProperty('name', 'Gaze');
    const body = bird.body;
    bird.pose('peck', rest);
    const position = body.position.clone();
    const rotation = body.quaternion.clone();
    const scale = body.scale.clone();
    return seconds => {
        // Start at rest, including for the first frame at t=0. All motion is
        // seekable from elapsed time, even when the tab skips a frame.
        const strike = period * Math.max(1, Math.round(seconds / period));
        const offset = seconds - strike;
        const active = offset > -approach && offset < recovery;
        const blink = 3.56 + 5.2 * Math.round((seconds - 3.56) / 5.2);
        const lid = Math.abs(blink - strike) > 2 ? Math.max(rest, 3.56 - Math.abs(seconds - blink)) : rest;
        bird.pose('peck', active ? contact + offset * 0.5 : lid);

        // The same rig plants both feet throughout. Blend the torso back to
        // upright so the eyelid clock never nods or stretches the whole bird.
        const idle = 1 - ease((offset + approach) / 0.64) * ease((recovery - offset) / 0.38);
        if (!idle) return;
        body.position.lerp(position, idle);
        body.quaternion.slerp(rotation, idle);
        body.scale.lerp(scale, idle);
        const t = seconds + phase * 7;
        const glance = t % 13;
        const look = ease((glance - 1) / 0.6) - ease((glance - 2.6) / 0.8)
            - ease((glance - 7.4) / 0.8) + ease((glance - 9.2) / 0.7);
        body.rotation.y += idle * 0.032 * look;
        body.rotation.x += idle * 0.008 * Math.sin(t * 1.55);
        for (const eye of eyes) eye.rotation.y += idle * 0.115 * look;
    };
}
