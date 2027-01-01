import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpServerResponse } from "effect/http";

const MIN_BYTES = 64 * 1024;
const MAX_BYTES = 32 * 1024 * 1024;
const RECOMPRESSED_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg"]);

class PhoneImageError extends Schema.TaggedError<PhoneImageError>()("PhoneImageError", {
  cause: Schema.Defect(),
}) {}

const toWebP = (bytes: Uint8Array) =>
  Effect.tryPromise({
    // Loaded on first use: it is a native module only phones need, and an install without it still
    // serves the originals.
    try: async () => {
      const { Transformer } = await import("@napi-rs/image");
      // `rotate` applies the camera's orientation, which the new file does not carry.
      return await new Transformer(bytes).rotate().webp(80);
    },
    catch: (cause) => new PhoneImageError({ cause }),
  });

/**
 * Recompresses a screenshot or photo on its way to a phone. It keeps every pixel, so zooming in
 * still shows detail. Other responses, and images that would not shrink, pass through.
 */
export const compressImageResponse = Effect.fn("compressImageResponse")(function* (
  response: HttpServerResponse.HttpServerResponse,
) {
  const { body, headers } = response;
  if (response.status !== 200 || (body._tag !== "Uint8Array" && body._tag !== "Stream")) {
    return response;
  }
  const type = (headers["content-type"] ?? body.contentType).split(";", 1)[0]!.trim();
  const size = Number(headers["content-length"] ?? body.contentLength);
  if (!RECOMPRESSED_TYPES.has(type.toLowerCase()) || !(size >= MIN_BYTES && size <= MAX_BYTES)) {
    return response;
  }
  const original =
    body._tag === "Uint8Array"
      ? body.body
      : Buffer.concat(
          yield* body.stream.pipe(
            Stream.mapError((cause) => new PhoneImageError({ cause })),
            Stream.runCollect,
          ),
        );
  const compressed = yield* toWebP(original).pipe(
    Effect.tapError((error) => Effect.logWarning("Could not compress an image.", { error })),
    Effect.orElseSucceed(() => original),
  );
  const shrank = compressed.byteLength < original.byteLength;
  const cacheControl = headers["cache-control"];
  return HttpServerResponse.uint8Array(shrank ? compressed : original, {
    contentType: shrank ? "image/webp" : type,
    headers: {
      ...(cacheControl === undefined ? {} : { "cache-control": cacheControl }),
      "x-content-type-options": "nosniff",
    },
  });
});
