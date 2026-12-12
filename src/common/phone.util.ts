/**
 * Canonicalizes a phone number for storage/lookup so the same real
 * number always compares equal regardless of how it was typed —
 * "+1 555-629-2767", "1 (555) 629-2767", and "15556292767" all become
 * "15556292767". This is deliberately NOT the same normalization as
 * WhatsappService.normalizePhone (which assumes India/91 for bare
 * 10-digit numbers for WhatsApp delivery specifically) — this one is
 * country-agnostic since User.phone has no notion of a default country.
 *
 * Used everywhere a phone number is written to or matched against the
 * User table (register, login, forgot-password) so User.phone is
 * always stored and queried in this one canonical shape.
 */
export function normalizePhone(raw: string): string {
  return raw.replace(/\D/g, '');
}

/**
 * Canonical key for matching a MEMBER's phone number (Member.phoneKey,
 * MemberAccount.phoneKey). Unlike normalizePhone above, this one does
 * assume India for a bare 10-digit number, because member numbers are
 * typed by front desk staff in every local format: "98400 12345",
 * "09840012345", "+91 98400 12345" and "919840012345" all become
 * "919840012345" — the same shape WhatsappService sends to.
 *
 * Returns null when there are no digits at all. The backfill in
 * migration 20261212120000_add_member_login applies the same rule in
 * SQL, so the two must stay identical.
 */
export function memberPhoneKey(raw: string | null | undefined): string | null {
  const digits = (raw ?? '').replace(/\D/g, '').replace(/^0+/, '');
  if (!digits) return null;
  return digits.length === 10 ? `91${digits}` : digits;
}
