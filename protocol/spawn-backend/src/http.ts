import {
  DomainError,
  id,
  parseCommissioningJson,
  publicErrorFields,
} from "./common";
import { boundedBytes, isJsonMediaType } from "./external-work/request-body";
export function success(
  data: unknown,
  status = 200,
  headers: HeadersInit = {},
): Response {
  // HeadersInit is not always a record: spreading a Headers instance or an
  // array of pairs into an object literal silently drops every header (a
  // Headers instance has no own enumerable keys, an array spreads to numeric
  // keys). Normalise through Headers so every form the type allows is sent,
  // keeping no-store unless the caller set a cache policy themselves.
  const merged = new Headers(headers);
  if (!merged.has("cache-control")) merged.set("cache-control", "no-store");
  // 204/205/304 are null-body statuses: Response.json with a body throws
  // TypeError, so a handler answering success(data, 204) crashed instead
  // of returning the no-content response it asked for.
  if (status === 204 || status === 205 || status === 304) {
    return new Response(null, {
      status,
      headers: merged,
    });
  }
  return Response.json(
    { data, request_id: id("request") },
    { status, headers: merged },
  );
}
export function failure(e: unknown): Response {
  const d =
    e instanceof DomainError ? e : new DomainError("INTERNAL_ERROR", 500, true);
  return Response.json(
    {
      error: { code: d.code, message: d.message, retryable: d.retryable, ...publicErrorFields(d) },
      request_id: id("request"),
    },
    { status: d.status, headers: { "cache-control": "no-store" } },
  );
}
export async function jsonBody(request: Request): Promise<unknown> {
  if (!isJsonMediaType(request.headers.get("content-type")))
    throw new DomainError("JSON_REQUIRED", 415);

  try {
    // Read through the bounded reader the rest of the backend uses: the cap
    // trips while streaming instead of after request.text() has already
    // materialised an unbounded body, and strict UTF-8 decoding refuses
    // bytes that text() would silently repair with U+FFFD inside a string.
    // Parse through the strict parser the rest of the backend already
    // uses: bare JSON.parse silently collapses duplicate object members
    // last-wins and keeps non-finite numbers (1e999) and lone-surrogate
    // strings, so the value a handler sees can differ from the body a
    // signer or logger saw. parseCommissioningJson refuses all three
    // with the same INVALID_JSON/400 this catch already returns.
    return parseCommissioningJson(
      new TextDecoder("utf-8", { fatal: true }).decode(
        await boundedBytes(request, 131072),
      ),
      131072,
    );
  } catch (cause) {
    if (cause instanceof DomainError) {
      if (cause.code === "EXTERNAL_BODY_TOO_LARGE")
        throw new DomainError("BODY_TOO_LARGE", 413);
      throw cause;
    }
    throw new DomainError("INVALID_JSON", 400);
  }
}
