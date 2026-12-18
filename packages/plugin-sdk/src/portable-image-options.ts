export const PORTABLE_IMAGE_OPTIONS_FEATURE = 'or3-plugin-image-options-v1';

export const PORTABLE_IMAGE_SIZES = {
    '16:9': ['1280x720', '1536x864', '2048x1152'],
    '1:1': ['1024x1024', '1536x1536', '2048x2048'],
    '9:16': ['720x1280', '864x1536', '1152x2048'],
} as const;

export const PORTABLE_IMAGE_QUALITIES = ['low', 'medium', 'high'] as const;

export type PortableImageSize = (typeof PORTABLE_IMAGE_SIZES)[keyof typeof PORTABLE_IMAGE_SIZES][number];
export type PortableImageQuality = (typeof PORTABLE_IMAGE_QUALITIES)[number];
