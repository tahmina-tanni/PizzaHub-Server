import { describe, expect, it, vi } from "vitest";
import { MAX_IMAGE_BYTES } from "../src/config/constants.js";
import { AppError } from "../src/lib/errors.js";
import {
  isAllowedImageMimeType,
  isImgbbImageUrl,
  uploadMenuImage,
} from "../src/services/media.service.js";

describe("Media service (ImgBB upload)", () => {
  const sampleBuffer = Buffer.from("fake-png-bytes");

  it("validates allowed MIME types and ImgBB CDN URLs", () => {
    expect(isAllowedImageMimeType("image/jpeg")).toBe(true);
    expect(isAllowedImageMimeType("image/png; charset=utf-8")).toBe(true);
    expect(isAllowedImageMimeType("image/webp")).toBe(true);
    expect(isAllowedImageMimeType("image/gif")).toBe(false);
    expect(isAllowedImageMimeType("application/pdf")).toBe(false);

    expect(isImgbbImageUrl("https://i.ibb.co/abc123/pizza.jpg")).toBe(true);
    expect(isImgbbImageUrl("http://i.ibb.co/abc123/pizza.jpg")).toBe(false);
    expect(isImgbbImageUrl("https://evil.example.com/pizza.jpg")).toBe(false);
    expect(isImgbbImageUrl("not-a-url")).toBe(false);
  });

  it("uploads a valid image to ImgBB and returns its HTTPS CDN URL", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          data: {
            url: "https://i.ibb.co/test123/pepperoni.png",
            display_url: "https://i.ibb.co/test123/pepperoni-display.png",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const result = await uploadMenuImage({
      buffer: sampleBuffer,
      mimeType: "image/png",
      apiKey: "secret-imgbb-key",
      fetchImpl: fetchMock,
    });

    expect(result).toEqual({ url: "https://i.ibb.co/test123/pepperoni.png" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain("https://api.imgbb.com/1/upload?key=secret-imgbb-key");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBeInstanceOf(FormData);
  });

  it("rejects unsupported MIME types, empty payloads, oversized buffers, and missing API key", async () => {
    await expect(
      uploadMenuImage({ buffer: sampleBuffer, mimeType: "image/svg+xml", apiKey: "k" }),
    ).rejects.toMatchObject({ status: 415, code: "UNSUPPORTED_IMAGE_TYPE" });

    await expect(
      uploadMenuImage({ buffer: Buffer.alloc(0), mimeType: "image/jpeg", apiKey: "k" }),
    ).rejects.toMatchObject({ status: 400, code: "IMAGE_REQUIRED" });

    await expect(
      uploadMenuImage({
        buffer: Buffer.alloc(MAX_IMAGE_BYTES + 1),
        mimeType: "image/webp",
        apiKey: "k",
      }),
    ).rejects.toMatchObject({ status: 413, code: "IMAGE_TOO_LARGE" });

    await expect(
      uploadMenuImage({ buffer: sampleBuffer, mimeType: "image/png", apiKey: "   " }),
    ).rejects.toMatchObject({ status: 503, code: "UPLOAD_NOT_CONFIGURED" });
  });

  it("maps upstream ImgBB errors and untrusted URLs to generic 502 errors without leaking secrets", async () => {
    const networkFailure = vi.fn<typeof fetch>().mockRejectedValue(new Error("connect ETIMEDOUT secret-imgbb-key"));
    await expect(
      uploadMenuImage({
        buffer: sampleBuffer,
        mimeType: "image/jpeg",
        apiKey: "secret-imgbb-key",
        fetchImpl: networkFailure,
      }),
    ).rejects.toMatchObject({ status: 502, code: "IMAGE_UPLOAD_FAILED" });

    const upstream500 = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("Internal upstream error", { status: 500 }),
    );
    await expect(
      uploadMenuImage({
        buffer: sampleBuffer,
        mimeType: "image/jpeg",
        apiKey: "secret-imgbb-key",
        fetchImpl: upstream500,
      }),
    ).rejects.toMatchObject({ status: 502, code: "IMAGE_UPLOAD_FAILED" });

    const invalidJson = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("not json", { status: 200 }),
    );
    await expect(
      uploadMenuImage({
        buffer: sampleBuffer,
        mimeType: "image/jpeg",
        apiKey: "secret-imgbb-key",
        fetchImpl: invalidJson,
      }),
    ).rejects.toMatchObject({ status: 502, code: "IMAGE_UPLOAD_FAILED" });

    const untrustedHost = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({ success: true, data: { url: "https://evil.example.com/a.png" } }),
        { status: 200 },
      ),
    );
    try {
      await uploadMenuImage({
        buffer: sampleBuffer,
        mimeType: "image/jpeg",
        apiKey: "secret-imgbb-key",
        fetchImpl: untrustedHost,
      });
      expect.unreachable("Should have rejected untrusted host");
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).status).toBe(502);
      expect((error as AppError).message).not.toContain("secret-imgbb-key");
    }
  });
});
