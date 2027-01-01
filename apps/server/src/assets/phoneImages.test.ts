import { assert, describe, it } from "@effect/vitest";
import { Transformer } from "@napi-rs/image";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { HttpServerResponse } from "effect/http";

import { compressImageResponse } from "./phoneImages.ts";

const WIDTH = 900;
const HEIGHT = 600;
// A gradient with noise, which a PNG cannot shrink.
let noise = 1;
const pixels = Uint8Array.from({ length: WIDTH * HEIGHT * 4 }, (_, index) => {
  if (index % 4 === 3) return 255;
  noise = (Math.imul(noise, 1_103_515_245) + 12_345) & 0x7fffffff;
  return (index >> 14) + (noise >>> 26);
});
const source = Transformer.fromRgbaPixels(pixels, WIDTH, HEIGHT);
const png = Effect.promise(() => source.png());
/** A JPEG whose EXIF says the camera was held upright (orientation 6). */
const uprightPhoto = Effect.promise(async () => {
  const jpeg = await source.jpeg(95);
  const exif = Buffer.from(
    "ffe1002245786966000049492a0008000000010012010300010000000600000000000000",
    "hex",
  );
  return Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]);
});
const respond = (bytes: Uint8Array, contentType = "image/png", status = 200) =>
  HttpServerResponse.uint8Array(bytes, {
    status,
    contentType,
    headers: { "cache-control": "private, max-age=60", etag: '"original"' },
  });
const read = (response: HttpServerResponse.HttpServerResponse) =>
  Effect.promise(async () => {
    const web = HttpServerResponse.toWeb(response);
    return { headers: web.headers, bytes: new Uint8Array(await web.arrayBuffer()) };
  });

describe("compressImageResponse", () => {
  it.effect("shrinks an image without losing a pixel of its size", () =>
    Effect.gen(function* () {
      const original = yield* png;
      const streamed = HttpServerResponse.stream(Stream.make(original), {
        contentType: "image/png",
        headers: { "content-length": String(original.byteLength) },
      });
      for (const response of [respond(original), streamed]) {
        const { bytes, headers } = yield* read(yield* compressImageResponse(response));
        const { format, width, height } = yield* Effect.promise(() =>
          new Transformer(bytes).metadata(),
        );
        assert.deepStrictEqual(
          { format, width, height },
          {
            format: "webp",
            width: WIDTH,
            height: HEIGHT,
          },
        );
        assert.isBelow(bytes.byteLength, original.byteLength / 2);
        assert.strictEqual(headers.get("content-type"), "image/webp");
        assert.strictEqual(headers.get("content-length"), String(bytes.byteLength));
        assert.isNull(headers.get("etag"));
      }
    }),
  );

  it.effect("keeps a photo upright", () =>
    Effect.gen(function* () {
      const { bytes } = yield* read(
        yield* compressImageResponse(respond(yield* uprightPhoto, "image/jpeg")),
      );
      const { format, width, height } = yield* Effect.promise(() =>
        new Transformer(bytes).metadata(),
      );
      assert.deepStrictEqual(
        { format, width, height },
        { format: "webp", width: HEIGHT, height: WIDTH },
      );
    }),
  );

  it.effect("serves an image it cannot read as it is", () =>
    Effect.gen(function* () {
      const broken = new Uint8Array(100_000).fill(7);
      const { bytes, headers } = yield* read(yield* compressImageResponse(respond(broken)));
      assert.deepStrictEqual(bytes, broken);
      assert.strictEqual(headers.get("content-type"), "image/png");
    }),
  );

  it.effect("leaves small images, other files and partial responses alone", () =>
    Effect.gen(function* () {
      const original = yield* png;
      for (const response of [
        respond(original.subarray(0, 1_000)),
        respond(original, "image/gif"),
        respond(original, "application/pdf"),
        respond(original, "image/png", 206),
      ]) {
        assert.strictEqual(yield* compressImageResponse(response), response);
      }
    }),
  );
});
