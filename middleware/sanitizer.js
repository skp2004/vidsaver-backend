const net = require('net');

/**
 * Characters that could be dangerous if ever passed to a shell or command context.
 */
const DANGEROUS_CHARS_REGEX = /[;&|`$<>\\!\n\r\0]/g;

/**
 * Check whether an IP address or hostname points to a local/private network (SSRF protection).
 */
function isPrivateOrLocalHost(hostname) {
  if (!hostname) return true;
  const lower = hostname.toLowerCase();

  // Block localhost variants and internal domain suffixes
  if (
    lower === 'localhost' ||
    lower === '127.0.0.1' ||
    lower === '::1' ||
    lower === '0.0.0.0' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal')
  ) {
    return true;
  }

  // Check IPv4 private / loopback / link-local ranges
  if (net.isIPv4(lower)) {
    const parts = lower.split('.').map(Number);
    const [a, b] = parts;
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  }

  // Check IPv6 loopback / unique local / link-local
  if (net.isIPv6(lower)) {
    if (lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) {
      return true;
    }
  }

  return false;
}

/**
 * Validate and sanitize a media URL.
 * Returns { valid: true, url: sanitizedUrl } or { valid: false, error: string }.
 */
function validateAndSanitizeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { valid: false, error: 'Please provide a valid URL.' };
  }

  // Trim whitespace and strip dangerous shell characters
  const cleaned = rawUrl.trim().replace(DANGEROUS_CHARS_REGEX, '');

  if (cleaned.length === 0 || cleaned.length > 2048) {
    return { valid: false, error: 'URL length is invalid.' };
  }

  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    return { valid: false, error: 'Invalid URL format. Please include http:// or https://' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, error: 'Only HTTP and HTTPS URLs are supported.' };
  }

  if (isPrivateOrLocalHost(parsed.hostname)) {
    return { valid: false, error: 'Local or private network URLs are not permitted.' };
  }

  return { valid: true, url: parsed.toString() };
}

/**
 * Express middleware to sanitize request body fields and validate `url` when present.
 */
function sanitizeRequest(req, res, next) {
  if (!req.body || typeof req.body !== 'object') {
    return next();
  }

  // Sanitize string fields in req.body
  for (const [key, value] of Object.entries(req.body)) {
    if (typeof value === 'string') {
      req.body[key] = value.trim().replace(DANGEROUS_CHARS_REGEX, '');
    }
  }

  // If `url` is present in the request, validate it strictly
  if (req.body.url !== undefined) {
    const result = validateAndSanitizeUrl(req.body.url);
    if (!result.valid) {
      return res.status(400).json({ error: result.error });
    }
    req.body.url = result.url;
  }

  next();
}

module.exports = {
  sanitizeRequest,
  validateAndSanitizeUrl,
  isPrivateOrLocalHost,
};
