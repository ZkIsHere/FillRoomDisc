/**
 * Error classification and safe formatting helpers for the voice runtime.
 *
 * These helpers intentionally work with `unknown` values: discord.js throws a
 * variety of error shapes (DiscordjsError, REST errors, WebSocket close events,
 * plain Error instances). The runtime only needs to answer two questions:
 *
 * 1. Is this a permanent error that should stop retrying (bad token, fatal
 *    gateway close code, disallowed intents)?
 * 2. How can this be logged without ever leaking a bot token?
 */

/**
 * Permanent Discord gateway/voice close codes.
 *
 * - 4003: not authenticated
 * - 4004: authentication failed (invalid token)
 * - 4010: invalid shard
 * - 4011: sharding required
 * - 4012: invalid API version
 * - 4013: invalid intent(s)
 * - 4014: disallowed intent(s)
 */
export const FATAL_CLOSE_CODES: ReadonlySet<number> = new Set([
  4003, 4004, 4010, 4011, 4012, 4013, 4014,
]);

/**
 * Returns true when a gateway/voice close code is permanent.
 * @param code - WebSocket close code.
 * @returns True for {@link FATAL_CLOSE_CODES} members.
 */
export function isFatalCloseCode(code: number): boolean {
  return FATAL_CLOSE_CODES.has(code);
}

/** Discord.js error codes that represent permanent login failures. */
const FATAL_LOGIN_MARKERS: readonly string[] = [
  'TokenInvalid',
  'TokenMissing',
  'DisallowedIntents',
];

/** HTTP status codes that mean the credentials/permissions are permanently wrong. */
const FATAL_LOGIN_HTTP_STATUS: readonly number[] = [401, 403];

/** Gateway close codes that indicate an invalid token during login. */
const FATAL_LOGIN_CLOSE_CODES: readonly number[] = [4004, 4014];

/**
 * Checks a string-shaped error field against the permanent login markers.
 * Handles both `{ name: 'TokenInvalid' }` and discord.js' decorated
 * `{ name: 'Error [TokenInvalid]' }` shape.
 */
function matchesFatalLoginMarker(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return FATAL_LOGIN_MARKERS.some((marker) => value === marker || value.includes(marker));
}

/**
 * Returns true when an error means login can never succeed without operator
 * intervention (invalid/missing token, disallowed intents, HTTP 401/403, or a
 * fatal WebSocket close code).
 *
 * The error cause chain is inspected so wrapped errors are classified too.
 *
 * @param error - Error-like value of any shape.
 * @returns True when retrying login would be pointless.
 */
export function isFatalLoginError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;

  while (
    current !== null &&
    current !== undefined &&
    (typeof current === 'object' || typeof current === 'function') &&
    !seen.has(current)
  ) {
    seen.add(current);
    const record = current as Record<string, unknown>;

    if (matchesFatalLoginMarker(record['name'])) return true;
    if (matchesFatalLoginMarker(record['code'])) return true;

    const numericCode = record['code'];
    if (typeof numericCode === 'number') {
      if (FATAL_LOGIN_CLOSE_CODES.includes(numericCode)) return true;
      if (FATAL_LOGIN_HTTP_STATUS.includes(numericCode)) return true;
    }

    for (const key of ['status', 'statusCode', 'httpStatus', 'closeCode'] as const) {
      const value = record[key];
      if (typeof value !== 'number') continue;
      if (FATAL_LOGIN_HTTP_STATUS.includes(value)) return true;
      if (FATAL_LOGIN_CLOSE_CODES.includes(value)) return true;
    }

    current = record['cause'];
  }

  return false;
}

/**
 * Patterns for token-like strings that must never reach a log sink.
 * Covers Discord bot tokens (`base64.base64.base64`), bearer headers, and long
 * opaque secrets (including the placeholder-style tokens used in tests).
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:Bot|Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{20,}\b/g,
  /\b[A-Za-z0-9_-]{20,}\b/g,
];

/**
 * Redacts token-like substrings from arbitrary text.
 * @param text - Text that may contain a secret.
 * @returns Text with secret-looking runs replaced by `[REDACTED]`.
 */
export function redactSecrets(text: string): string {
  let output = text;
  for (const pattern of SECRET_PATTERNS) {
    output = output.replace(pattern, '[REDACTED]');
  }
  return output;
}

/**
 * Returns a short, log-safe description of any error-like value.
 *
 * The result includes the error name and code/status when available, but never
 * includes raw object properties (so a `token` field can never leak) and
 * redacts token-like substrings from messages. A bounded cause chain is included.
 *
 * @param error - Value thrown or emitted by a client/connection.
 * @returns Human-readable, secret-free description.
 */
export function describeError(error: unknown): string {
  try {
    if (error === null) return 'null';
    if (error === undefined) return 'undefined';
    if (typeof error === 'string') return redactSecrets(error);
    if (typeof error !== 'object' && typeof error !== 'function') {
      return redactSecrets(String(error));
    }

    const record = error as Record<string, unknown>;
    const name = typeof record['name'] === 'string' ? record['name'] : undefined;
    const rawCode = record['code'] ?? record['status'] ?? record['statusCode'] ?? record['closeCode'];
    const code =
      typeof rawCode === 'string' || typeof rawCode === 'number' ? String(rawCode) : undefined;
    const rawMessage = record['message'] ?? record['reason'];
    const message = typeof rawMessage === 'string' ? rawMessage : undefined;

    const parts: string[] = [];
    if (name !== undefined && name.length > 0) parts.push(name);
    if (code !== undefined && code.length > 0) parts.push(`code=${code}`);

    let text = parts.join(' ');
    if (message !== undefined && message.length > 0) {
      text = text.length > 0 ? `${text}: ${message}` : message;
    }

    if (text.length === 0) {
      try {
        text = String(error);
      } catch {
        text = Object.prototype.toString.call(error);
      }
    }

    const cause = record['cause'];
    if (cause !== undefined && cause !== null && cause !== error) {
      const causeText = describeError(cause);
      if (causeText !== 'undefined' && causeText !== 'null' && causeText !== 'unknown error') {
        text = text.length > 0 ? `${text} (cause: ${causeText})` : causeText;
      }
    }

    return redactSecrets(text);
  } catch {
    return 'unknown error';
  }
}
