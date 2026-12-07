/**
 * Helpers for extracting sanitized HTTP request metadata (IP & User-Agent).
 */

export function extractClientIp(req) {
  const forwarded = req?.headers?.["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  if (
    Array.isArray(forwarded) &&
    forwarded.length > 0 &&
    typeof forwarded[0] === "string"
  ) {
    const first = forwarded[0].split(",")[0].trim();
    if (first) return first;
  }
  return req?.ip || req?.socket?.remoteAddress || null;
}

export function extractRequestMetadata(req) {
  const rawUserAgent =
    (typeof req?.get === "function" ? req.get("user-agent") : undefined) ??
    req?.headers?.["user-agent"] ??
    null;
  const userAgent =
    typeof rawUserAgent === "string" && rawUserAgent.trim()
      ? rawUserAgent.trim()
      : null;

  return {
    ipAddress: extractClientIp(req),
    userAgent,
  };
}
