/** Setting and field names whose values must never be returned to a client. */
export const SENSITIVE_KEY =
  /(pass(word)?|secret|token|auth|credential|api[-_]?key|access[-_]?key|private|key$|[-_]key|salt|hash|cert|signing|connection[-_]?string|dsn)/i;

/** Placeholder returned in place of a redacted value. Never deploy a value containing it. */
export const REDACTED = "[redacted]";

// Starts at `://`, not at the scheme: matching the scheme is quadratic on long unbroken text.
const CREDENTIAL_URL = /(:\/\/)[^/\s]*@/g;
const QUERY_PARAM = /([?&])([^=&\s#]+)=([^&\s#]*)/gi;
const QUERY_SECRET_KEY = /^(sig|signature|jwt)$/i;

function isSensitiveQueryName(name: string): boolean {
  return SENSITIVE_KEY.test(name) || QUERY_SECRET_KEY.test(name);
}

/** Redacts URL credentials and query-parameter values whose name is sensitive. */
export function redactString(text: string): string {
  return text
    .replace(CREDENTIAL_URL, `$1${REDACTED}@`)
    .replace(QUERY_PARAM, (match, separator: string, name: string, value: string) =>
      value === "" || !isSensitiveQueryName(name) ? match : `${separator}${name}=${REDACTED}`,
    );
}

/** Deep-redacts values: sensitive field names, URL credentials and sensitive query parameters. */
export function redactSecrets(value: unknown, key?: string): unknown {
  if (key !== undefined && SENSITIVE_KEY.test(key)) return REDACTED;
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item));
  if (typeof value === "string") return redactString(value);
  if (value !== null && typeof value === "object") {
    const copy: Record<string, unknown> = {};
    for (const [entryKey, entryValue] of Object.entries(value)) {
      copy[entryKey] = redactSecrets(entryValue, entryKey);
    }
    return copy;
  }
  return value;
}

const JSON_FIELD = /"((?:[^"\\]|\\.)*)"(\s*:\s*)("(?:[^"\\]|\\.)*(?:"|$)|[^,}\]\s]+)/g;

/**
 * Redacts text that may hold JSON. Node-RED sends debug objects as JSON text, where field
 * names are invisible to redactSecrets. Text cut off mid-way no longer parses, so its
 * sensitive fields are matched one by one instead.
 */
export function redactJsonText(text: string): string {
  if (!/^\s*[[{]/.test(text)) return redactString(text);
  try {
    return JSON.stringify(redactSecrets(JSON.parse(text)));
  } catch {
    return redactString(text).replace(JSON_FIELD, (match, name: string, separator: string) =>
      SENSITIVE_KEY.test(name) ? `"${name}"${separator}"${REDACTED}"` : match,
    );
  }
}

/** Returns the dotted path of the first string containing the placeholder, or undefined. */
export function findRedactedPlaceholder(value: unknown, path = ""): string | undefined {
  if (typeof value === "string") return value.includes(REDACTED) ? path || "(value)" : undefined;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findRedactedPlaceholder(value[index], `${path}[${index}]`);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      const found = findRedactedPlaceholder(entry, path ? `${path}.${key}` : key);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}
