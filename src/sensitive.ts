/** Setting and field names whose values must never be returned to a client. */
export const SENSITIVE_KEY =
  /(pass(word)?|secret|token|auth|credential|api[-_]?key|access[-_]?key|private|key$|[-_]key|salt|hash|cert|signing|connection[-_]?string|dsn)/i;
