import { SHOP_LISTING_IMAGE_MAX_BYTES } from '~~/shared/shop/listings';

export const LOGO_FILE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'];
const SIZE = 256;
const MAX_FILE_BYTES = 10 * 1024 * 1024;

/** Any logo file as a small image of at most 256 pixels a side. Drawing an SVG here also drops its scripts and links. */
export async function readLogo(file: File): Promise<string> {
    if (!LOGO_FILE_TYPES.includes(file.type)) throw new Error('Choose a PNG, JPEG, WebP or SVG image.');
    if (file.size > MAX_FILE_BYTES) throw new Error('This image is larger than 10 MB. Choose a smaller one.');
    const source = URL.createObjectURL(file);
    try {
        const image = new Image();
        image.src = source;
        await image.decode();
        // An SVG can have no size of its own.
        const width = image.naturalWidth || SIZE;
        const height = image.naturalHeight || SIZE;
        const scale = file.type === 'image/svg+xml' ? SIZE / Math.max(width, height) : Math.min(1, SIZE / Math.max(width, height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
        // Browsers that cannot write WebP return a PNG instead.
        const logo = canvas.toDataURL('image/webp', 0.9);
        if (logo.length * 0.75 > SHOP_LISTING_IMAGE_MAX_BYTES) throw new Error();
        return logo;
    } catch {
        throw new Error('This image could not be used. Choose another file.');
    } finally {
        URL.revokeObjectURL(source);
    }
}
