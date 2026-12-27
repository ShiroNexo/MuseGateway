// Apply only to diagnostics. Successful chat content and tool arguments are user data.
export function redactDiagnostic(value) {
    if (typeof value !== "string") return value;
    return value
        .replace(/(\bBearer[ \t]+)[^\s"'&,;{}]+/gi, "$1[REDACTED]")
        .replace(/(\b(?:set-cookie|cookie|authorization)["']?\s*[:=]\s*)[^\r\n]+/gi, "$1[REDACTED]")
        .replace(/(\b(?:hatch_[a-z0-9_]+|(?:access|refresh|auth|gateway|(?:noise)?notary|id)[_-]?token|token|(?:x[-_])?api[-_]?key|client[_-]?secret|password)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|[^\s&;,}]+)/gi, "$1[REDACTED]");
}
