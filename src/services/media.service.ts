import { z } from "zod";
import {
  ALLOWED_IMAGE_MIME_TYPES,
  IMGBB_IMAGE_HOST,
  MAX_IMAGE_BYTES,
} from "../config/constants.js";
import { AppError } from "../lib/errors.js";

const IMGBB_UPLOAD_URL = "https://api.imgbb.com/1/upload";
const UPLOAD_TIMEOUT_MS = 15_000;

const allowedMimeTypes = new Set<string>(ALLOWED_IMAGE_MIME_TYPES);

const extensionByMimeType: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

export function normalizeImageMimeType(value: string | undefined): string {
  return (value ?? "").split(";")[0]!.trim().toLowerCase();
}

export function isAllowedImageMimeType(value: string | undefined): boolean {
  return allowedMimeTypes.has(normalizeImageMimeType(value));
}

/** Only HTTPS images served by ImgBB's own CDN may be stored. */
export function isImgbbImageUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === IMGBB_IMAGE_HOST;
  } catch {
    return false;
  }
}

export const imgbbImageUrlSchema = z
  .string()
  .trim()
  .max(500, "The image URL is too long.")
  .refine(
    (value) => isImgbbImageUrl(value),
    "Upload the image through PizzaHub before saving.",
  );

export interface UploadImageOptions {
  buffer: Buffer | undefined;
  mimeType: string | undefined;
  apiKey: string | undefined;
  fetchImpl?: typeof fetch;
}

export interface UploadedImage {
  url: string;
}

interface ImgbbResponse {
  success?: boolean;
  data?: {
    url?: unknown;
    display_url?: unknown;
  };
}

/**
 * Uploads a single menu image to ImgBB and returns its hosted HTTPS URL.
 *
 * The provider key never leaves the server. Provider failures are reduced to
 * a generic error so no upstream body or key material reaches the client.
 */
export async function uploadMenuImage(options: UploadImageOptions): Promise<UploadedImage> {
  const mimeType = normalizeImageMimeType(options.mimeType);

  if (!allowedMimeTypes.has(mimeType)) {
    throw new AppError(
      415,
      "UNSUPPORTED_IMAGE_TYPE",
      "Only JPEG, PNG, and WebP images are supported.",
    );
  }

  if (!options.buffer || options.buffer.length === 0) {
    throw new AppError(400, "IMAGE_REQUIRED", "Choose an image file to upload.");
  }

  if (options.buffer.length > MAX_IMAGE_BYTES) {
    throw new AppError(
      413,
      "IMAGE_TOO_LARGE",
      "The uploaded image is too large. Choose a file under 5 MB.",
    );
  }

  const apiKey = options.apiKey?.trim();
  if (!apiKey) {
    throw new AppError(
      503,
      "UPLOAD_NOT_CONFIGURED",
      "Image uploads are not configured on this server.",
    );
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const form = new FormData();
  const blob = new Blob([new Uint8Array(options.buffer)], { type: mimeType });
  form.append("image", blob, `menu-image.${extensionByMimeType[mimeType] ?? "png"}`);

  let response: Response;
  try {
    response = await fetchImpl(`${IMGBB_UPLOAD_URL}?key=${encodeURIComponent(apiKey)}`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
  } catch {
    throw new AppError(
      502,
      "IMAGE_UPLOAD_FAILED",
      "The image could not be uploaded. Please try again.",
    );
  }

  if (!response.ok) {
    throw new AppError(
      502,
      "IMAGE_UPLOAD_FAILED",
      "The image could not be uploaded. Please try again.",
    );
  }

  let payload: ImgbbResponse;
  try {
    payload = (await response.json()) as ImgbbResponse;
  } catch {
    throw new AppError(
      502,
      "IMAGE_UPLOAD_FAILED",
      "The image could not be uploaded. Please try again.",
    );
  }

  const candidate = payload.data?.url ?? payload.data?.display_url;
  if (payload.success === false || typeof candidate !== "string" || !isImgbbImageUrl(candidate)) {
    throw new AppError(
      502,
      "IMAGE_UPLOAD_FAILED",
      "The image could not be uploaded. Please try again.",
    );
  }

  return { url: candidate };
}
