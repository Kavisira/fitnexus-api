import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'crypto';

/** 6-digit code from a cryptographic RNG (not Math.random). */
export function generateSignInCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

/** HMAC of a sign-in code, keyed by a server secret and bound to the
 * phone number, so the stored value is useless without the secret. */
export function hashSignInCode(secret: string, phoneKey: string, code: string): string {
  return createHmac('sha256', secret).update(`${phoneKey}:${code}`).digest('hex');
}

/** Constant-time comparison of two hex digests. */
export function hashesMatch(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Opaque refresh token handed to the client (never stored as-is). */
export function generateRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Short, human label for the Devices & security screen, e.g.
 * "Android phone · installed app" or "Chrome on Windows". */
export function describeDevice(userAgent: string | undefined, installed: boolean): string {
  const ua = userAgent ?? '';
  const os = /iPhone/i.test(ua)
    ? 'iPhone'
    : /iPad/i.test(ua)
      ? 'iPad'
      : /Android/i.test(ua)
        ? 'Android phone'
        : /Windows/i.test(ua)
          ? 'Windows'
          : /Macintosh|Mac OS X/i.test(ua)
            ? 'Mac'
            : /Linux/i.test(ua)
              ? 'Linux'
              : 'Unknown device';
  if (installed) {
    return `${os} · installed app`;
  }
  const browser = /Edg\//i.test(ua)
    ? 'Edge'
    : /Firefox\//i.test(ua)
      ? 'Firefox'
      : /Chrome\//i.test(ua)
        ? 'Chrome'
        : /Safari\//i.test(ua)
          ? 'Safari'
          : 'Browser';
  return `${browser} on ${os}`;
}

/** Client IP, honouring the proxy header Vercel sets. */
export function clientIp(req: { headers?: Record<string, string | string[] | undefined>; ip?: string }): string {
  const forwarded = req.headers?.['x-forwarded-for'];
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',')[0];
  return (first ?? req.ip ?? 'unknown').trim();
}
