# PersonalStorage

A small authenticated, file-backed storage API.

## Endpoints

All requests use a single filename segment and authenticate with the `token` query parameter.

- `GET /store/{filename}?token=...` reads a file and returns its content with a strong SHA-256 `ETag`.
- `POST /store/{filename}?token=...` creates or replaces a file. JSON requests use `{"content":"..."}`; non-JSON requests store the raw UTF-8 body.
- `DELETE /store/{filename}?token=...` deletes a file.

## Conditional writes

Use the ETag returned by GET to prevent lost updates. Send the exact ETag in the `If-Match` request header when replacing the file. The server checks the ETag and performs the replacement while holding a per-filename lock. A stale version receives `412 Precondition Failed`, with the current ETag when the file still exists.

Use `If-None-Match: *` to create a file only when it does not exist. Ordinary POST requests without conditional headers retain last-writer-wins behavior for backwards compatibility. GET and successful POST responses include ETags. DELETE uses the same per-file lock.

## Limits and runtime

- Request body limit: 128 MiB.
- Files are written with restrictive permissions through a temporary file and atomic rename.
- Storage directory: `./store`.
- Listen address: `0.0.0.0:8400`.
- Required environment variable: `STORE_TOKEN`.

The compare-and-swap lock is process-local. Run one server process per storage directory; multiple independent server processes sharing the same directory would need an inter-process lock.