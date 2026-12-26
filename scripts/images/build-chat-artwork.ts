/** Regenerate static artwork copies. Requires Python with Pillow/WebP/AVIF. */
import { resolve } from 'node:path';
const result = Bun.spawnSync([
    process.env.OR3_ARTWORK_PYTHON ?? 'python3', '-c', `
from pathlib import Path
from PIL import Image
import sys
root = Path(sys.argv[1]) / 'public'
out = root / 'chat-artwork'
out.mkdir(exist_ok=True)
birds_only = '--bird-avif-only' in sys.argv[2:]
for name in ['bird-on-cloud', 'bird-on-cloud-dark', 'blank-chat-background', 'blank-chat-bg-dark']:
    background = name.startswith('blank-chat-')
    if birds_only and background:
        continue
    image = Image.open(root / (name + '.webp'))
    webp_widths = [768, 1448] if background else [480, 960]
    if birds_only:
        webp_widths = []
    avif_widths = [768, 1448] if background else [480, 720, 960, 1280]
    for width in sorted(set(webp_widths + avif_widths)):
        resized = image.resize((width, round(image.height * width / image.width)), Image.Resampling.LANCZOS)
        if width in webp_widths:
            resized.save(out / f'{name}-{width}.webp', format='WEBP', quality=80, method=6)
        if width in avif_widths:
            options = dict(quality=80, speed=6)
            if not background:
                # Keep more detail in the smaller image, displayed near native size.
                options.update(quality=61 if width == 480 else 59, speed=1, advanced={'tune': 'ssim'})
            if background and width == 1448:
                # Match the 17–19 KB backgrounds while preserving full chroma and alpha.
                options.update(quality=67 if name.endswith('-dark') else 59, subsampling='4:4:4')
            resized.save(out / f'{name}-{width}.avif', format='AVIF', **options)
`, resolve(import.meta.dir, '../..'), ...Bun.argv.slice(2),
], { stdout: 'inherit', stderr: 'inherit' });
if (result.exitCode !== 0) throw new Error('Artwork generation failed; originals are unchanged.');
