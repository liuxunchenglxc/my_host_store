
const PORT = 8400;
const STORE_DIR = Deno.env.get("STORE_DIR") || "./store";
const MAX_BODY_BYTES = 128 * 1024 * 1024; // 128 MiB

const STORE_TOKEN = Deno.env.get("STORE_TOKEN");

if (!STORE_TOKEN) {
  throw new Error("Missing environment variable: STORE_TOKEN");
}

const encoder = new TextEncoder();
const writeQueues = new Map<string, Promise<void>>();

class BodyTooLargeError extends Error { }

function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders: HeadersInit = {},
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

async function etagFor(bytes: Uint8Array): Promise<string> {
  // Copy into an ArrayBuffer-backed view for Web Crypto's BufferSource type.
  const input = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(input).set(bytes);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return `"${Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")}"`;
}

async function withFileLock<T>(filename: string, operation: () => Promise<T>): Promise<T> {
  const previous = writeQueues.get(filename) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const tail = previous.then(() => gate);
  writeQueues.set(filename, tail);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (writeQueues.get(filename) === tail) writeQueues.delete(filename);
  }
}

// Constant-time style token comparison.
function tokenMatches(received: string): boolean {
  const a = encoder.encode(received);
  const b = encoder.encode(STORE_TOKEN);

  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);

  for (let i = 0; i < length; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }

  return diff === 0;
}

// Validate and decode the filename.
function getFilename(url: URL): string {
  const prefix = "/store/";

  if (!url.pathname.startsWith(prefix)) {
    throw new Error("Invalid route");
  }

  const encoded = url.pathname.slice(prefix.length);

  // Only one filename segment is allowed.
  if (!encoded || encoded.includes("/")) {
    throw new Error("Invalid filename");
  }

  let filename: string;

  try {
    filename = decodeURIComponent(encoded);
  } catch {
    throw new Error("Invalid filename encoding");
  }

  if (
    filename === "." ||
    filename === ".." ||
    filename.includes("/") ||
    filename.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(filename) ||
    encoder.encode(filename).byteLength > 255
  ) {
    throw new Error("Invalid filename");
  }

  return filename;
}

// Read the request body with a size limit.
async function readRequestBody(
  request: Request,
): Promise<Uint8Array> {
  const reader = request.body?.getReader();

  if (!reader) {
    return new Uint8Array();
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) break;
      if (!value) continue;

      totalBytes += value.byteLength;

      if (totalBytes > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new BodyTooLargeError();
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const result = new Uint8Array(totalBytes);
  let offset = 0;

  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return result;
}

// Save through a temporary file and atomic rename.
// Concurrent writes to the same filename are resolved by the last rename.
async function saveFile(
  filename: string,
  content: string,
): Promise<void> {
  const targetPath = `${STORE_DIR}/${filename}`;
  const temporaryPath = `${STORE_DIR}/.${crypto.randomUUID()}.tmp`;
  const data = encoder.encode(content);

  try {
    await Deno.writeFile(temporaryPath, data, {
      mode: 0o600,
    });

    await Deno.rename(temporaryPath, targetPath);
  } finally {
    try {
      await Deno.remove(temporaryPath);
    } catch {
      // The temporary file has usually already been renamed.
    }
  }
}

export async function handleRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);

  // Route validation.
  if (!url.pathname.startsWith("/store/")) {
    return jsonResponse({ error: "Not Found" }, 404);
  }

  // Only GET, POST and DELETE are supported.
  if (
    request.method !== "GET" &&
    request.method !== "POST" &&
    request.method !== "DELETE"
  ) {
    return jsonResponse(
      { error: "Method Not Allowed" },
      405,
    );
  }

  // Filename validation.
  let filename: string;

  try {
    filename = getFilename(url);
  } catch {
    return jsonResponse(
      { error: "Invalid filename" },
      400,
    );
  }

  // Token authentication.
  const tokens = url.searchParams.getAll("token");

  if (
    tokens.length !== 1 ||
    !tokenMatches(tokens[0])
  ) {
    return jsonResponse(
      { error: "Unauthorized" },
      401,
    );
  }

  const filePath = `${STORE_DIR}/${filename}`;

  // DELETE: Remove a file under the same per-file lock used by conditional writes.
  if (request.method === "DELETE") {
    return await withFileLock(filename, async () => {
      try {
        await Deno.remove(filePath);
        return jsonResponse({ ok: true, filename, deleted: true });
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) {
          return jsonResponse({ error: "File Not Found" }, 404);
        }
        console.error("File delete error:", error);
        return jsonResponse({ error: "Internal Server Error" }, 500);
      }
    });
  }

  // GET: Read file.
  if (request.method === "GET") {
    try {
      const content = await Deno.readFile(filePath);
      const etag = await etagFor(content);

      return new Response(content, {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "ETag": etag,
        },
      });
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        return jsonResponse(
          { error: "File Not Found" },
          404,
        );
      }

      console.error("File read error:", error);

      return jsonResponse(
        { error: "Internal Server Error" },
        500,
      );
    }
  }

  // POST: Save or overwrite file.
  let body: Uint8Array;

  try {
    body = await readRequestBody(request);
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return jsonResponse(
        { error: "Request body too large" },
        413,
      );
    }

    return jsonResponse(
      { error: "Failed to read request body" },
      400,
    );
  }

  let bodyText: string;

  try {
    bodyText = new TextDecoder("utf-8", {
      fatal: true,
    }).decode(body);
  } catch {
    return jsonResponse(
      { error: "Request body must be valid UTF-8" },
      400,
    );
  }

  let content: string;

  const contentType = (
    request.headers.get("content-type") ?? ""
  ).toLowerCase();

  if (contentType.includes("application/json")) {
    try {
      const payload = JSON.parse(bodyText) as {
        content?: unknown;
      };

      if (
        typeof payload !== "object" ||
        payload === null ||
        typeof payload.content !== "string"
      ) {
        return jsonResponse(
          { error: 'JSON body must contain a string field named "content"' },
          400,
        );
      }

      content = payload.content;
    } catch {
      return jsonResponse(
        { error: "Invalid JSON body" },
        400,
      );
    }
  } else {
    // For text/plain and other non-JSON content types,
    // the entire request body is the file content.
    content = bodyText;
  }

  const ifMatch = request.headers.get("if-match");
  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifMatch && ifNoneMatch) {
    return jsonResponse({ error: "Use only one conditional write header" }, 400);
  }
  if (ifNoneMatch && ifNoneMatch !== "*") {
    return jsonResponse({ error: "If-None-Match only supports '*'" }, 400);
  }

  return await withFileLock(filename, async () => {
    let current: Uint8Array | null = null;
    try {
      current = await Deno.readFile(filePath);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }

    const currentEtag = current ? await etagFor(current) : null;
    if (ifMatch !== null) {
      const matches = current !== null && (ifMatch === "*" || ifMatch === currentEtag);
      if (!matches) {
        return jsonResponse(
          { error: "Precondition Failed", reason: "File version does not match If-Match" },
          412,
          currentEtag ? { "ETag": currentEtag } : {},
        );
      }
    }
    if (ifNoneMatch === "*" && current !== null) {
      return jsonResponse(
        { error: "Precondition Failed", reason: "File already exists" },
        412,
        currentEtag ? { "ETag": currentEtag } : {},
      );
    }

    try {
      await saveFile(filename, content);
      const savedBytes = encoder.encode(content);
      const etag = await etagFor(savedBytes);
      return jsonResponse(
        {
          ok: true,
          filename,
          bytes: savedBytes.byteLength,
        },
        200,
        { "ETag": etag },
      );
    } catch (error) {
      console.error("File write error:", error);
      return jsonResponse({ error: "Internal Server Error" }, 500);
    }
  });
}

// Initialize storage directory.
await Deno.mkdir(STORE_DIR, {
  recursive: true,
  mode: 0o700,
});

if (import.meta.main) {
  console.log(`Store API listening on 0.0.0.0:${PORT}`);
  Deno.serve(
    {
      hostname: "0.0.0.0",
      port: PORT,
    },
    handleRequest,
  );
}
