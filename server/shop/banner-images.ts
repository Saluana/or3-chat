import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import { createError, getRequestHeader, setResponseHeader, setResponseStatus, type H3Event } from 'h3';
import { imageMeta } from 'image-meta';
import {
    SHOP_BANNER_IMAGE_MAX_BYTES, SHOP_BANNER_IMAGE_MAX_DIMENSION, SHOP_BANNER_IMAGE_SAVE_MAX_BYTES, ShopBannerImageIdSchema,
    type ShopStorefront,
} from '~~/shared/shop/storefront';
import { shopPath, writeShopBytes } from './files';

const imagePath = (...parts: string[]) => shopPath('banner-images', ...parts);
const dataUrl = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/;
const pngStart = Buffer.from('89504e470d0a1a0a', 'hex');
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');

function imageType(bytes: Buffer) {
    // Gate the metadata parser to the three supported raster containers.
    const png = bytes.length >= 45 && bytes.subarray(0, 8).equals(pngStart) && bytes.subarray(-12).equals(pngEnd);
    const jpeg = bytes.length > 4 && bytes.readUInt16BE(0) === 0xffd8 && bytes.readUInt16BE(bytes.length - 2) === 0xffd9;
    const webp = bytes.length >= 30 && bytes.toString('ascii', 0, 4) === 'RIFF'
        && bytes.toString('ascii', 8, 12) === 'WEBP' && bytes.readUInt32LE(4) + 8 === bytes.length;
    if (!png && !jpeg && !webp) return;

    const { type, width, height } = imageMeta(bytes);
    if (!width || !height || width > SHOP_BANNER_IMAGE_MAX_DIMENSION || height > SHOP_BANNER_IMAGE_MAX_DIMENSION) return;
    if (png && type === 'png') return 'image/png';
    if (jpeg && type === 'jpg') return 'image/jpeg';
    if (webp && type === 'webp') return 'image/webp';
}

function invalidImage(): never {
    throw createError({
        statusCode: 400,
        statusMessage: 'Choose a valid PNG, JPEG or WebP image up to 1 MiB and 4096 pixels on each side.',
        data: { code: 'banner_image_invalid' },
    });
}

export function decodeShopImage(source: string, maxBytes: number) {
    if (source.length > 4 * Math.ceil(maxBytes / 3) + 32) return;
    const match = dataUrl.exec(source);
    if (!match?.[2]) return;
    const bytes = Buffer.from(match[2], 'base64');
    if (bytes.length > maxBytes || bytes.toString('base64') !== match[2]) return;
    try {
        const contentType = imageType(bytes);
        if (contentType && contentType === match[1]) return { bytes, contentType };
    } catch {
        return;
    }
}

function referencedImages(storefront: ShopStorefront | null): Set<string> {
    return new Set(storefront?.sections.flatMap((section) => section.kind === 'banner' && section.image ? [section.image] : []));
}

/** Validate the entire draft before writing immutable, content-addressed files. */
export async function storeBannerImages(storefront: ShopStorefront, previous: ShopStorefront | null): Promise<ShopStorefront> {
    const references = referencedImages(previous);
    const uploads = new Map<string, Buffer>();
    let total = 0;
    const sections = storefront.sections.map((section) => {
        if (section.kind !== 'banner' || section.image === undefined) return section;
        if (references.has(section.image)) return section;
        const { bytes } = decodeShopImage(section.image, SHOP_BANNER_IMAGE_MAX_BYTES) ?? invalidImage();
        total += bytes.length;
        if (total > SHOP_BANNER_IMAGE_SAVE_MAX_BYTES) {
            throw createError({ statusCode: 413, statusMessage: 'Save up to 8 MiB of new banner images at a time.' });
        }
        const image = createHash('sha256').update(bytes).digest('hex');
        uploads.set(image, bytes);
        return { ...section, image };
    });
    // Remove abandoned uploads from interrupted saves while keeping the current layout intact.
    await pruneBannerImages(previous);
    for (const [image, bytes] of uploads) await writeShopBytes(imagePath(image), bytes);
    return { sections };
}

/** Called under the storefront writer lock using the current durable layout. */
export async function pruneBannerImages(storefront: ShopStorefront | null): Promise<void> {
    const references = referencedImages(storefront);
    const names = await fs.readdir(imagePath()).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
    });
    for (const name of names) {
        const uploadTemp = /^\.[a-f0-9-]{36}\.tmp$/.test(name);
        if ((uploadTemp || ShopBannerImageIdSchema.safeParse(name).success) && !references.has(name)) {
            await fs.rm(imagePath(name), { force: true });
        }
    }
}

/** Only call after checking the requested public image is currently visible. */
export function shopImageCached(event: H3Event, identity: string): boolean {
    const etag = '"' + identity + '"';
    setResponseHeader(event, 'ETag', etag);
    setResponseHeader(event, 'Cache-Control', 'private, max-age=31536000, immutable');
    const matches = getRequestHeader(event, 'if-none-match')?.split(',').some(value => value.trim().replace(/^W\//, '') === etag);
    if (matches) setResponseStatus(event, 304);
    return Boolean(matches);
}

/** Serve only images referenced by the caller's authorized layout. */
export async function serveBannerImage(event: H3Event, id: string | undefined, storefront: ShopStorefront | null, admin = false): Promise<Buffer | undefined> {
    const notFound = () => createError({ statusCode: 404, statusMessage: 'Banner image not found.' });
    setResponseHeader(event, 'Cache-Control', 'no-store');
    if (!ShopBannerImageIdSchema.safeParse(id).success || !id || !storefront?.sections.some(
        (section) => section.kind === 'banner' && section.image === id && (admin || section.visible),
    )) throw notFound();

    const file = await fs.open(imagePath(id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        .catch((error: NodeJS.ErrnoException) => {
            if (['ENOENT', 'ELOOP'].includes(error.code ?? '')) throw notFound();
            throw error;
        });
    try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > SHOP_BANNER_IMAGE_MAX_BYTES) throw notFound();
        if (!admin && shopImageCached(event, id)) return;
        const bytes = await file.readFile();
        const detected = createHash('sha256').update(bytes).digest('hex') === id && imageType(bytes);
        if (!detected) {
            setResponseHeader(event, 'Cache-Control', 'no-store');
            throw notFound();
        }
        setResponseHeader(event, 'Content-Type', detected);
        setResponseHeader(event, 'X-Content-Type-Options', 'nosniff');
        return bytes;
    } finally {
        await file.close();
    }
}
