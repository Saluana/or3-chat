import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_REFERENCE_BYTES, MAX_RESULT_BYTES, MediaFailure, mediaType } from '~~/shared/or-media/provider';

const execute = promisify(execFile);
const input = ['-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0', '-use_absolute_path', '0'];
const options = (cwd: string, signal: AbortSignal) => ({
    cwd, signal, env: { PATH: `/usr/local/bin:${process.env.PATH || '/usr/bin:/bin'}` },
    maxBuffer: 65536, killSignal: 'SIGKILL' as const,
});
let active = 0;

async function probe(cwd: string, file: string, signal: AbortSignal) {
    const { stdout } = await execute('ffprobe', ['-v', 'error', ...input, '-show_entries',
        'stream=codec_type,codec_name,width,height,duration:stream_side_data=rotation', '-of', 'json', file],
    { ...options(cwd, signal), timeout: 8000 });
    const { streams } = JSON.parse(stdout) as { streams: { codec_type: string; codec_name: string; width: number;
        height: number; duration: string; side_data_list?: { rotation?: number }[] }[] };
    const video = streams.find(s => s.codec_type === 'video');
    const duration = Number(video?.duration);
    if (!video || !(duration >= 0.1 && duration <= (file === 'joined.mp4' ? 240.2 : 120)) || !['h264', 'hevc', 'vp9', 'av1'].includes(video.codec_name)
        || !(video.width >= 16 && video.width <= 4096 && video.height >= 16 && video.height <= 4096)
        || video.width * video.height > 4096 * 2160) throw new Error('Unsupported clip');
    const rotated = video.side_data_list?.some(side => Math.abs(side.rotation ?? 0) % 180 === 90);
    return { width: rotated ? video.height : video.width, height: rotated ? video.width : video.height,
        audio: streams.some(s => s.codec_type === 'audio'), duration };
}

// Each request uses private files, fixed arguments and local MOV/MP4 demuxing.
// Probe before a paid call. On join failure the paid scene is still recoverable.
async function processClips(first: Uint8Array, signal: AbortSignal, second?: Uint8Array) {
    if (active >= 2) throw new MediaFailure('Video joining is busy. Try again shortly.', 503);
    active++;
    let dir: string | undefined;
    try {
        signal.throwIfAborted();
        if (first.length > MAX_REFERENCE_BYTES || (second && second.length > MAX_RESULT_BYTES)) throw new Error();
        mediaType('video', first);
        dir = await mkdtemp(join(tmpdir(), 'or3-scenes-'));
        const opts = options(dir, signal);
        await writeFile(join(dir, 'original.mp4'), first);
        const a = await probe(dir, 'original.mp4', signal);
        if (!second) {
            await execute('ffmpeg', ['-v', 'error', '-h', 'encoder=libx264'], { ...opts, timeout: 5000 })
                .then(({ stdout }) => { if (!stdout.includes('Encoder libx264')) throw new Error(); });
            return;
        }
        mediaType('video', second);
        await writeFile(join(dir, 'scene.mp4'), second);
        const b = await probe(dir, 'scene.mp4', signal);
        const w = a.width - a.width % 2;
        const h = a.height - a.height % 2;
        const sound = a.audio || b.audio;
        const filters = [a, b].flatMap((clip, i) => {
            const video = '[' + i + ':v:0]setpts=PTS-STARTPTS,fps=30,scale=' + w + ':' + h +
                ':force_original_aspect_ratio=decrease:force_divisible_by=2,pad=' + w + ':' + h +
                ':(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[v' + i + ']';
            if (!sound) return [video];
            const src = clip.audio ? '[' + i + ':a:0]aresample=48000,aformat=channel_layouts=stereo,apad'
                : 'anullsrc=r=48000:cl=stereo';
            return [video, src + ',atrim=duration=' + clip.duration + ',asetpts=PTS-STARTPTS[a' + i + ']'];
        });
        filters.push(sound ? '[v0][a0][v1][a1]concat=n=2:v=1:a=1[out][audio]' : '[v0][v1]concat=n=2:v=1:a=0[out]');
        const source = (file: string) => [...input, '-threads', '2', '-max_pixels', '8847360', '-i', file];
        await execute('ffmpeg', ['-v', 'error', '-nostdin', '-xerror', '-filter_complex_threads', '2',
            ...source('original.mp4'), ...source('scene.mp4'), '-filter_complex', filters.join(';'), '-map', '[out]',
            ...(sound ? ['-map', '[audio]', '-c:a', 'aac'] : []), '-map_metadata', '-1', '-map_chapters', '-1',
            '-c:v', 'libx264', '-threads', '2', '-preset', 'veryfast', '-crf', '19', '-movflags', '+faststart',
            '-t', String(a.duration + b.duration + 0.2), '-fs', String(MAX_RESULT_BYTES), 'joined.mp4'],
        { ...opts, timeout: 90000 });
        const output = join(dir, 'joined.mp4');
        if ((await stat(output)).size >= MAX_RESULT_BYTES) throw new Error();
        const joined = await probe(dir, 'joined.mp4', signal);
        if (Math.abs(joined.duration - a.duration - b.duration) > 0.2 || joined.audio !== sound) throw new Error();
        return await readFile(output);
    } catch {
        signal.throwIfAborted();
        throw new MediaFailure(second ? 'Could not join the clips. Keep the new scene separately.'
            : 'Cannot join this MP4 here. Use a supported clip up to 120 seconds or generate a separate scene.', 400);
    } finally {
        active--;
        if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
}

export async function checkSceneSource(bytes: Uint8Array, signal: AbortSignal) {
    await processClips(bytes, signal);
}
export async function joinScene(first: Uint8Array, second: Uint8Array, signal: AbortSignal) {
    const result = await processClips(first, signal, second);
    if (!result) throw new MediaFailure('Missing joined video.');
    return result;
}
