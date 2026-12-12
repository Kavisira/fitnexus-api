// Limits and lifetimes for member-app sign-in. These match the agreed
// design (sign-in flows 1–10); change them here only.

/** How long a WhatsApp/email sign-in code works. Same as staff OTPs. */
export const CODE_TTL_MINUTES = 10;
/** Minimum gap between two code requests for one number. */
export const RESEND_AFTER_SECONDS = 30;
/** Codes per number per rolling hour before the number is locked. */
export const MAX_CODE_REQUESTS_PER_HOUR = 5;
/** Wrong codes in a row before the number is locked. */
export const MAX_WRONG_CODES = 5;
/** How long a lock lasts (front desk can clear it sooner). */
export const LOCK_MINUTES = 15;
/** Sign-in requests (code + verify) per IP address per rolling hour. */
export const MAX_REQUESTS_PER_IP_PER_HOUR = 40;
/** One "ask the front desk for help" per number per this many minutes. */
export const HELP_REQUEST_COOLDOWN_MINUTES = 60;

/** Access tokens are short-lived; the app renews them with the refresh token. */
export const ACCESS_TOKEN_TTL = '15m';
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
/** "Keep me signed in": the session slides forward this far on each use. */
export const REMEMBER_ME_DAYS = 30;
/** Session length when "Keep me signed in" is off. */
export const SHORT_SESSION_HOURS = 12;
/** Lifetime of the token that lets a member pick between memberships. */
export const SELECTION_TOKEN_TTL = '10m';

/** JWT `type` claims. Staff JwtStrategy rejects any token that has one. */
export const MEMBER_TOKEN_TYPE = 'member';
export const MEMBER_SELECTION_TOKEN_TYPE = 'member-select';

/** Why a session ended — sent to the app so the sign-in screen can explain it. */
export type SessionEndReason =
  | 'SIGNED_OUT'
  | 'SIGNED_OUT_ELSEWHERE'
  | 'SIGNED_OUT_BY_GYM'
  | 'ACCESS_DISABLED'
  | 'PHONE_CHANGED'
  | 'SWITCHED_MEMBERSHIP'
  | 'EXPIRED';
