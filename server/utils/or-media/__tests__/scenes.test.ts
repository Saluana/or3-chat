import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { continueVideo, videoHash, videoHistory } from '../continuation';
import { checkSceneSource, joinScene } from '../scenes';

it('only reuses a provider job for identical bytes in the same scope before expiry', () => {
    const base = 'https://openrouter.ai/api/v1';
    const scopes = ['connection', 'user', 'workspace', base, 'google/gemini-omni-1.2-flash'] as const;
    const jobs = videoHistory(...scopes);
    const data = Buffer.from('verified video');
    const hash = videoHash(data);
    jobs.remember('https://example.com/videos/other', data, Date.now() + 30000);
    expect(jobs.lookup(hash)).toBeUndefined();
    const now = Date.now();
    jobs.remember(base + '/videos/legit', data, now + 30000);
    expect(jobs.lookup(hash)).toBe('legit');
    expect(jobs.lookup(videoHash(Buffer.from('other')))).toBeUndefined();
    for (let i = 0; i < scopes.length; i++) {
        const changed = scopes.map((part, index) => i === index ? part + '2' : part);
        expect(videoHistory(changed[0]!, changed[1]!, changed[2]!, changed[3]!, changed[4]!).lookup(hash)).toBeUndefined();
    }
    jobs.remember(base + '/videos/expired', Buffer.from('old'), now - 1);
    expect(jobs.lookup(videoHash(Buffer.from('old')))).toBeUndefined();
    const body = { task: 'extend', input_references: ['clip'] };
    expect(continueVideo(body, jobs.lookup(hash))).toEqual({ task: 'extend', previous_job_id: 'legit' });
    expect(continueVideo(body, undefined)).toBe(body);
    expect(continueVideo({ ...body, task: 'edit' }, 'legit')).toHaveProperty('input_references');
});

it.skipIf(!process.env.OR3_FFMPEG_TEST)('joins real silent and voiced MP4 shots in order and allows another cut', async () => {
    const signal = AbortSignal.timeout(20000);
    const clip = (audio: boolean) => execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
        'color=c=' + (audio ? 'blue:s=90x160' : 'red:s=160x90') + ':r=24:d=1',
        ...(audio ? ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1'] : []),
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1']);
    const first = clip(false);
    const second = clip(true);
    await checkSceneSource(first, signal);
    await expect(checkSceneSource(first.subarray(0, 24), signal)).rejects.toThrow();
    const result = await joinScene(first, second, signal);
    const third = await joinScene(result, first, signal);
    const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', 'pipe:0'],
        { input: third, encoding: 'utf8' }));
    expect(info.streams[0]).toMatchObject({ width: 160, height: 90, codec_name: 'h264' });
    expect(info.streams[1].codec_name).toBe('aac');
    expect(Number(info.streams[0].duration)).toBeCloseTo(3, 1);
    const rgb = execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-vf', 'fps=1,crop=2:2,scale=1:1',
        '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { input: third });
    expect([...rgb].map(x => x > 180)).toEqual([true, false, false, false, false, true, true, false, false]);
}, 25000);
