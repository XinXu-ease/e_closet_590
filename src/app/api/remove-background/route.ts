const LEONARDO_REMOVE_BG_ENDPOINT =
  "https://cloud.leonardo.ai/api/rest/v2/generationssync";
const MAX_PROXY_FILE_SIZE = 4 * 1024 * 1024;
const ACCEPTED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const ACCEPTED_RESULT_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

type LeonardoError = {
  message?: string;
  extensions?: {
    code?: string;
    statusCode?: number | string;
  };
};

type LeonardoResponse = {
  blockedCount?: number;
  code?: string;
  cost?: {
    amount?: string;
    unit?: string;
  };
  error?: string;
  errors?: LeonardoError[];
  id?: string;
  results?: Array<{
    contentType?: string;
    dataB64?: string;
    url?: string;
  }>;
};

type LeonardoEnvelope = LeonardoResponse & {
  generateSync?: LeonardoResponse;
};

export const runtime = "nodejs";
export const maxDuration = 60;

function jsonError(message: string, status: number) {
  return Response.json(
    { error: message },
    { status, headers: { "Cache-Control": "no-store" } },
  );
}

function connectionError(error: unknown) {
  const cause = error instanceof Error && "cause" in error
    ? error.cause
    : undefined;
  const code = cause && typeof cause === "object" && "code" in cause
    ? String(cause.code)
    : "";

  if (code === "EACCES" || code === "EPERM") {
    return "The server is blocked from connecting to Leonardo.Ai. Allow outbound HTTPS access and restart the development server.";
  }
  return "The server could not connect to Leonardo.Ai. Check its internet, firewall, or proxy settings.";
}

function providerStatus(responseStatus: number, errors: LeonardoError[] = []) {
  const extensionStatus = Number(errors[0]?.extensions?.statusCode);
  if (Number.isInteger(extensionStatus) && extensionStatus >= 400 && extensionStatus <= 599) {
    return extensionStatus;
  }
  if (responseStatus >= 400 && responseStatus <= 599) {
    return responseStatus;
  }
  return 502;
}

function providerError(responseStatus: number, errors: LeonardoError[] = []) {
  const status = providerStatus(responseStatus, errors);
  const providerMessage = errors.find((error) => error.message?.trim())?.message?.trim();
  const details = errors
    .map((error) => `${error.message ?? ""} ${error.extensions?.code ?? ""}`)
    .join(" ")
    .toLowerCase();

  if (status === 401 || status === 403 || /api.?key|auth|unauthor/.test(details)) {
    return {
      message: "Background removal credentials were rejected. Check LEONARDO_API_KEY.",
      status: status === 401 ? 401 : 403,
    };
  }
  if (status === 402 || /balance|billing|credit|payment/.test(details)) {
    return {
      message: "Background removal credits are unavailable. Add Leonardo API credits and try again.",
      status: 402,
    };
  }
  if (status === 429) {
    return {
      message: "Background removal is temporarily rate limited. Try again shortly.",
      status,
    };
  }
  if (/content moderation|inappropriate|nsfw/.test(details)) {
    return {
      message: "The image was blocked by the background-removal service.",
      status: 422,
    };
  }
  if (/bad-request|validation-failed|unexpected variable|invalid/.test(details)) {
    return {
      message: providerMessage
        ? `Leonardo rejected the request: ${providerMessage.slice(0, 240)}`
        : "Leonardo rejected the background-removal request.",
      status: 400,
    };
  }
  if (status >= 500) {
    if (providerMessage) {
      return {
        message: `Leonardo rejected the request: ${providerMessage.slice(0, 240)}`,
        status,
      };
    }
    return {
      message: "The background-removal service is temporarily unavailable.",
      status,
    };
  }
  return {
    message: "The image could not be processed by the background-removal service.",
    status,
  };
}

async function parseLeonardoResponse(response: Response) {
  try {
    const envelope = await response.json() as LeonardoEnvelope;
    return envelope.generateSync ?? envelope;
  } catch {
    return null;
  }
}

function decodeBase64Image(value: string) {
  const normalized = value.replace(/\s/g, "");
  if (
    !normalized
    || normalized.length % 4 === 1
    || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)
  ) {
    return null;
  }

  const decoded = Buffer.from(normalized, "base64");
  return decoded.length ? Uint8Array.from(decoded).buffer : null;
}

function isTrustedResultUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:"
      && (
        url.hostname === "cdn.leonardo.ai"
        || url.hostname.endsWith(".leonardo.ai")
        || url.hostname.endsWith(".amazonaws.com")
      );
  } catch {
    return false;
  }
}

async function downloadResult(url: string, signal: AbortSignal) {
  if (!isTrustedResultUrl(url)) {
    return null;
  }

  const response = await fetch(url, {
    headers: { Accept: "image/webp,image/png,image/jpeg" },
    cache: "no-store",
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    return null;
  }

  const contentType = response.headers.get("content-type")?.split(";", 1)[0] || "";
  if (!ACCEPTED_RESULT_TYPES.has(contentType)) {
    return null;
  }

  return {
    contentType,
    data: await response.arrayBuffer(),
  };
}

export async function POST(request: Request) {
  const apiKey = process.env.LEONARDO_API_KEY?.trim();
  if (!apiKey) {
    return jsonError(
      "Background removal is not configured. Add LEONARDO_API_KEY to the server environment.",
      503,
    );
  }

  const requestLength = Number(request.headers.get("content-length") || 0);
  if (requestLength > MAX_PROXY_FILE_SIZE + 128 * 1024) {
    return jsonError("The prepared image is too large to process.", 413);
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return jsonError("The upload could not be read.", 400);
  }

  const image = formData.get("image");
  if (!(image instanceof File)) {
    return jsonError("An image file is required.", 400);
  }
  if (!ACCEPTED_IMAGE_TYPES.has(image.type)) {
    return jsonError("Only JPEG, PNG, and WebP images are supported.", 415);
  }
  if (image.size > MAX_PROXY_FILE_SIZE) {
    return jsonError("The prepared image is too large to process.", 413);
  }

  const imageData = Buffer.from(await image.arrayBuffer()).toString("base64");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 55_000);

  try {
    const response = await fetch(LEONARDO_REMOVE_BG_ENDPOINT, {
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "remove-bg",
        public: false,
        ephemeral: true,
        base64: false,
        parameters: {
          size: "auto",
          type: "auto",
          format: "webp",
          guidances: {
            image_reference: [
              { image: { type: "BASE64", data: imageData } },
            ],
          },
        },
      }),
      cache: "no-store",
      signal: controller.signal,
    });

    const payload = await parseLeonardoResponse(response);
    const providerErrors = [
      ...(payload?.errors ?? []),
      ...(payload?.error
        ? [{ message: payload.error, extensions: { code: payload.code } }]
        : []),
    ];
    if (!response.ok || providerErrors.length) {
      const failure = providerError(response.status, providerErrors);
      return jsonError(failure.message, failure.status);
    }
    if (!payload) {
      return jsonError("The background-removal service returned an invalid response.", 502);
    }

    const result = payload.results?.[0];
    if (!result) {
      console.warn("Leonardo remove-bg returned no result", {
        requestId: payload.id ?? null,
        responseFields: Object.keys(payload).sort().join(","),
        blockedCount: payload.blockedCount ?? 0,
        resultCount: payload.results?.length ?? 0,
        costAmount: payload.cost?.amount ?? null,
        costUnit: payload.cost?.unit ?? null,
      });
      const message = payload.blockedCount
        ? "The image was blocked by the background-removal service."
        : "The background-removal service returned no image.";
      return jsonError(message, 502);
    }

    let contentType = result.contentType || "image/webp";
    let imageResult = result.dataB64
      ? decodeBase64Image(result.dataB64)
      : null;

    if (!imageResult && result.url) {
      const downloaded = await downloadResult(result.url, controller.signal);
      imageResult = downloaded?.data ?? null;
      contentType = downloaded?.contentType ?? contentType;
    }

    if (!imageResult || !ACCEPTED_RESULT_TYPES.has(contentType)) {
      console.warn("Leonardo remove-bg returned an unusable result", {
        requestId: payload.id ?? null,
        resultFields: Object.keys(result).sort(),
        contentType,
        hasDataB64: Boolean(result.dataB64),
        hasUrl: Boolean(result.url),
      });
      return jsonError("The background-removal service returned an invalid result.", 502);
    }
    if (imageResult.byteLength > MAX_PROXY_FILE_SIZE) {
      return jsonError("The processed image is too large to return.", 502);
    }

    return new Response(imageResult, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      return jsonError("Background removal timed out. Try again.", 504);
    }
    return jsonError(connectionError(error), 502);
  } finally {
    clearTimeout(timeout);
  }
}
