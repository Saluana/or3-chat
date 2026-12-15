import { maxAnimationLength, maxPublishBytes, maxScreenshotLength, maxTemplateIconLength, type TemplatePage } from "~~/shared/workspace-templates/schema";

// Inline data URLs count towards the JSON request at their encoded size.
export const templateImageBudgetBytes = maxPublishBytes - 500_000;
export const templateImageBudgetMessage = 'Remove an image or choose a smaller one to stay within the page’s image limit.';

function inlineBytes(image?: string | null) {
  return image?.startsWith("data:") ? image.length : 0;
}

export function templateImageBytes(page: TemplatePage) {
  let bytes = inlineBytes(page.cover) + inlineBytes(page.icon);
  for (const section of page.sections) {
    if (section.type === "media") bytes += inlineBytes(section.image);
    if (section.type === "gallery") {
      for (const item of section.items) bytes += inlineBytes(item.image);
    }
    if (section.type === "features") {
      for (const item of section.items) bytes += inlineBytes(item.icon);
    }
  }
  return bytes;
}

export function checkTemplateImageBudget(page: TemplatePage, image: string, replaced?: string | null) {
  if (templateImageBytes(page) + inlineBytes(image) - inlineBytes(replaced) > templateImageBudgetBytes)
    throw new Error(templateImageBudgetMessage);
}

const sizes = {
  cover: { edge: 1200, max: 800_000 },
  screenshot: { edge: 1600, max: maxScreenshotLength },
  icon: { edge: 128, max: maxTemplateIconLength },
  shortcut: { edge: 192, max: 256_000 },
};

export async function readTemplateImage(file: File, kind: keyof typeof sizes) {
  if (
    !["image/jpeg", "image/png", "image/webp"].includes(file.type) ||
    file.size > 12_000_000
  )
    throw new Error("Choose a JPG, PNG or WebP under 12 MB.");
  const img = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    const square = kind === "icon" || kind === "shortcut";
    const w = square ? Math.min(img.width, img.height) : img.width;
    const h = square ? w : img.height;
    const scale = Math.min(1, sizes[kind].edge / Math.max(w, h));
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    canvas
      .getContext("2d")!
      .drawImage(
        img,
        (img.width - w) / 2,
        (img.height - h) / 2,
        w,
        h,
        0,
        0,
        canvas.width,
        canvas.height,
      );
    const mime = kind === "shortcut" ? "image/png" : "image/webp";
    const data = canvas.toDataURL(mime, 0.78);
    if (
      !data.startsWith("data:" + mime + ";") ||
      data.length > sizes[kind].max
    )
      throw new Error("Choose a smaller image.");
    return data;
  } finally {
    img.close();
  }
}

export const screenshotTypes = "image/png,image/jpeg,image/webp,image/gif";

// Animations are kept as uploaded; redrawing them on a canvas would keep only the first frame.
async function animated(file: File) {
  if (file.type === "image/gif") return true;
  if (file.type !== "image/webp") return false;
  const head = new Uint8Array(await file.slice(0, 21).arrayBuffer());
  const chunk = String.fromCharCode(...head.slice(12, 16));
  return chunk === "VP8X" && (head[20]! & 0x02) !== 0;
}

export async function readScreenshot(file: File) {
  if (!(await animated(file))) return readTemplateImage(file, "screenshot");
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Could not read this image."));
    reader.readAsDataURL(file);
  });
  if (data.length > maxAnimationLength)
    throw new Error("Animated screenshots must be under 1 MB. Shorten or compress the clip.");
  return data;
}
