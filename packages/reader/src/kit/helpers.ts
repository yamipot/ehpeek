import type { JSX } from "solid-js";
import type { ContentSource, PreviewItem } from "./interfaces";

const DEFAULT_ASPECT_RATIO = 1.42;
const SUPPORTED_IMAGE_EXTS = new Set(["avif", "bmp", "gif", "jpeg", "jpg", "png", "webp"]);

export function clamp(value: number, min: number, max: number): number {
  if (max < min) {
    return min;
  }

  return Math.min(max, Math.max(min, value));
}

export function normalizeUrl(url: string, baseUrl = window.location.href): string {
  try {
    return new URL(url, baseUrl).href;
  } catch {
    return "";
  }
}

export function normalizedAspectRatio(value: number | null | undefined, fallback: number): number {
  return value && Number.isFinite(value) && value > 0 ? value : fallback;
}

export function positiveNumber(value: number | null | undefined): number | null {
  return value && Number.isFinite(value) && value > 0 ? value : null;
}

export function stopEvent(event: Event): void {
  event.stopPropagation();
}

export function registerGlobalStyle(id: string, css: string): void {
  if (!css || document.getElementById(id)) {
    return;
  }

  const style = document.createElement("style");
  style.id = id;
  style.textContent = css;
  // document-start can run before the parser creates <head>.
  (document.head ?? document.documentElement).append(style);
}

export function targetSummary(target: EventTarget | null): string {
  if (!(target instanceof Element)) {
    return String(target);
  }

  const id = target.id ? `#${target.id}` : "";
  const className = typeof target.className === "string" && target.className ? `.${target.className.replace(/\s+/g, ".")}` : "";

  return `${target.tagName.toLowerCase()}${id}${className}`;
}

// A dynamic class assignment can erase Solid's separately applied classList.
// Resolve both together so changes to either preserve the caller's toggles.
export function widgetClass(
  base: string,
  props: Pick<JSX.HTMLAttributes<HTMLElement>, "class" | "classList">,
): string {
  const toggles = Object.entries(props.classList ?? {})
    .filter(([, enabled]) => enabled)
    .map(([name]) => name);
  return [base, props.class ?? "", ...toggles].join(" ");
}

export function listenForOutsidePress(options: {
  document: Document;
  contains: (target: Node) => boolean;
  event: "click" | "pointerdown";
  onOutsidePress: (event: MouseEvent | PointerEvent) => void;
}): () => void {
  const listener = (event: MouseEvent | PointerEvent) => {
    if (event.target instanceof Node && options.contains(event.target)) {
      return;
    }
    options.onOutsidePress(event);
  };
  options.document.addEventListener(options.event, listener);
  return () => options.document.removeEventListener(options.event, listener);
}

export type ImageListSourceOptions = {
  images: readonly string[];
  pageUrl?: string;
  aspectRatio?: number;
  preview?: boolean;
  fileName?: (pageNum: number, imageUrl: string, ext: string) => string;
};

/** Builds a ContentSource from a flat list of image URLs. */
export function createImageListSource(options: ImageListSourceOptions): ContentSource {
  const images = options.images;
  const aspectRatio = options.aspectRatio ?? DEFAULT_ASPECT_RATIO;
  const pageUrl = options.pageUrl ?? "";
  const previewItems: PreviewItem[] = options.preview
    ? images.map((url, index) => ({
        aspectRatio,
        pageNum: index + 1,
        pageUrl,
        thumbnail: {
          backgroundPosition: "",
          backgroundRepeat: "",
          backgroundSize: "",
          kind: "image",
          url,
          width: 160,
          height: Math.round(160 * aspectRatio),
        },
      }))
    : [];

  return {
    totalPages: images.length,
    initialPageNum: 1,
    aspectRatio,
    initialPreviewItems: previewItems,
    getPages: async (pageNums) =>
      pageNums.flatMap((pageNum) =>
        pageNum >= 1 && pageNum <= images.length
          ? [{ pageNum, url: pageUrl, aspectRatio }]
          : [],
      ),
    getPreviewItems: async (pageNums) =>
      previewItems.length === 0
        ? []
        : pageNums.flatMap((pageNum) => {
            const item = previewItems[pageNum - 1];
            return item ? [item] : [];
          }),
    loadImage: async (page) => {
      const pageNum = page.pageNum ?? 1;
      const imageUrl = images[pageNum - 1];
      if (!imageUrl) {
        throw new Error(`Missing image for page ${pageNum}.`);
      }
      const ext = imageExtension(imageUrl) || "webp";
      return {
        imageUrl,
        fileName: options.fileName ? options.fileName(pageNum, imageUrl, ext) : `page-${pageNum}.${ext}`,
      };
    },
  };
}

function imageExtension(url: string): string {
  try {
    const name = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
    const ext = name.match(/\.([a-z0-9]{2,5})$/i)?.[1]?.toLowerCase() ?? "";
    return SUPPORTED_IMAGE_EXTS.has(ext) ? ext : "";
  } catch {
    return "";
  }
}
