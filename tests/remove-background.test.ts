import assert from "node:assert/strict";
import test from "node:test";

import { POST } from "../src/app/api/remove-background/route";

function imageRequest() {
  const formData = new FormData();
  formData.set(
    "image",
    new File([Uint8Array.from([1, 2, 3])], "item.webp", { type: "image/webp" }),
  );
  return new Request("http://localhost/api/remove-background", {
    method: "POST",
    body: formData,
  });
}

test("Leonardo background-removal proxy", { concurrency: false }, async (t) => {
  const originalKey = process.env.LEONARDO_API_KEY;
  const originalFetch = globalThis.fetch;

  t.after(() => {
    if (originalKey === undefined) {
      delete process.env.LEONARDO_API_KEY;
    } else {
      process.env.LEONARDO_API_KEY = originalKey;
    }
    globalThis.fetch = originalFetch;
  });

  await t.test("requires a server-only Leonardo API key", async () => {
    delete process.env.LEONARDO_API_KEY;
    const response = await POST(imageRequest());

    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: "Background removal is not configured. Add LEONARDO_API_KEY to the server environment.",
    });
  });

  await t.test("sends the remove-bg model and returns decoded image bytes", async () => {
    process.env.LEONARDO_API_KEY = "test-key";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(
        String(input),
        "https://cloud.leonardo.ai/api/rest/v2/generationssync",
      );
      assert.equal(init?.method, "POST");

      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "Bearer test-key");
      assert.equal(headers.get("content-type"), "application/json");

      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, "remove-bg");
      assert.equal(body.public, false);
      assert.equal(body.ephemeral, true);
      assert.equal(body.base64, false);
      assert.equal(body.parameters.format, "webp");
      assert.deepEqual(body.parameters.guidances.image_reference, [
        { image: { type: "BASE64", data: "AQID" } },
      ]);

      return Response.json({
        blockedCount: 0,
        results: [{
          contentType: "image/webp",
          dataB64: Buffer.from("processed-image").toString("base64"),
        }],
      });
    }) as typeof fetch;

    const response = await POST(imageRequest());

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/webp");
    assert.equal(
      Buffer.from(await response.arrayBuffer()).toString(),
      "processed-image",
    );
  });

  await t.test("downloads a trusted Leonardo URL when inline image data is absent", async () => {
    process.env.LEONARDO_API_KEY = "test-key";
    let requestCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requestCount += 1;
      if (requestCount === 1) {
        assert.equal(
          String(input),
          "https://cloud.leonardo.ai/api/rest/v2/generationssync",
        );
        return Response.json({
          blockedCount: 0,
          results: [{
            contentType: "image/webp",
            url: "https://cdn.leonardo.ai/users/test/result.webp",
          }],
        });
      }

      assert.equal(
        String(input),
        "https://cdn.leonardo.ai/users/test/result.webp",
      );
      return new Response("downloaded-image", {
        headers: { "Content-Type": "image/webp" },
      });
    }) as typeof fetch;

    const response = await POST(imageRequest());

    assert.equal(requestCount, 2);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/webp");
    assert.equal(
      Buffer.from(await response.arrayBuffer()).toString(),
      "downloaded-image",
    );
  });

  await t.test("unwraps Leonardo's live generateSync response envelope", async () => {
    process.env.LEONARDO_API_KEY = "test-key";
    let requestCount = 0;
    globalThis.fetch = (async () => {
      requestCount += 1;
      if (requestCount === 1) {
        return Response.json({
          generateSync: {
            id: "generation-id",
            blockedCount: 0,
            results: [{
              contentType: "image/webp",
              url: "https://cdn.leonardo.ai/users/test/wrapped-result.webp",
            }],
          },
        });
      }

      return new Response("wrapped-image", {
        headers: { "Content-Type": "image/webp" },
      });
    }) as typeof fetch;

    const response = await POST(imageRequest());

    assert.equal(requestCount, 2);
    assert.equal(response.status, 200);
    assert.equal(
      Buffer.from(await response.arrayBuffer()).toString(),
      "wrapped-image",
    );
  });

  await t.test("turns Leonardo 200-with-errors credit failures into a 402", async () => {
    process.env.LEONARDO_API_KEY = "test-key";
    globalThis.fetch = (async () => Response.json({
      errors: [{
        message: "Insufficient API credit balance",
        extensions: { code: "BAD_REQUEST" },
      }],
    })) as typeof fetch;

    const response = await POST(imageRequest());

    assert.equal(response.status, 402);
    assert.deepEqual(await response.json(), {
      error: "Background removal credits are unavailable. Add Leonardo API credits and try again.",
    });
  });

  await t.test("handles Leonardo's singular authorization error format", async () => {
    process.env.LEONARDO_API_KEY = "test-key";
    globalThis.fetch = (async () => Response.json({
      error: "Authentication hook unauthorized this request",
      path: "$",
      code: "access-denied",
    })) as typeof fetch;

    const response = await POST(imageRequest());

    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), {
      error: "Background removal credentials were rejected. Check LEONARDO_API_KEY.",
    });
  });
});
