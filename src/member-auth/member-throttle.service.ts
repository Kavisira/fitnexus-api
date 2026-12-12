import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  HELP_REQUEST_COOLDOWN_MINUTES,
  LOCK_MINUTES,
  MAX_CODE_REQUESTS_PER_HOUR,
  MAX_REQUESTS_PER_IP_PER_HOUR,
  MAX_WRONG_CODES,
  RESEND_AFTER_SECONDS,
} from './member-auth.constants';

const HOUR_MS = 60 * 60 * 1000;

export const phoneThrottleKey = (phoneKey: string) => `phone:${phoneKey}`;
export const ipThrottleKey = (ip: string) => `ip:${ip}`;

function tooMany(code: string, message: string, retryAfterSeconds: number): HttpException {
  return new HttpException({ message, code, retryAfterSeconds }, HttpStatus.TOO_MANY_REQUESTS);
}

/**
 * Sign-in rate limits and lockouts, stored in member_auth_throttles.
 * Every rule applies to every phone number whether or not it's on file,
 * so a 429 never tells anyone that a number belongs to a member.
 */
@Injectable()
export class MemberThrottleService {
  constructor(private prisma: PrismaService) {}

  private row(key: string) {
    return this.prisma.memberAuthThrottle.upsert({ where: { key }, create: { key }, update: {} });
  }

  /** Throws 429 MEMBER_LOGIN_LOCKED while the key is locked. */
  async assertNotLocked(key: string): Promise<void> {
    const row = await this.prisma.memberAuthThrottle.findUnique({ where: { key } });
    if (row?.lockedUntil && row.lockedUntil.getTime() > Date.now()) {
      throw tooMany(
        'MEMBER_LOGIN_LOCKED',
        'Too many tries. Sign-in is locked for a few minutes.',
        Math.ceil((row.lockedUntil.getTime() - Date.now()) / 1000),
      );
    }
  }

  /** Counts one code request for a phone number: enforces the 30-second
   * resend gap and the per-hour cap (which locks the number). */
  async registerCodeRequest(key: string): Promise<void> {
    const row = await this.row(key);
    const now = Date.now();

    if (row.lastRequestAt && now - row.lastRequestAt.getTime() < RESEND_AFTER_SECONDS * 1000) {
      throw tooMany(
        'RESEND_TOO_SOON',
        'Please wait a moment before asking for a new code.',
        Math.ceil((RESEND_AFTER_SECONDS * 1000 - (now - row.lastRequestAt.getTime())) / 1000),
      );
    }

    const windowExpired = now - row.windowStart.getTime() > HOUR_MS;
    const count = windowExpired ? 0 : row.requestCount;
    if (count >= MAX_CODE_REQUESTS_PER_HOUR) {
      const lockedUntil = new Date(now + LOCK_MINUTES * 60 * 1000);
      await this.prisma.memberAuthThrottle.update({ where: { key }, data: { lockedUntil, requestCount: 0, windowStart: new Date(now) } });
      throw tooMany('MEMBER_LOGIN_LOCKED', 'Too many codes requested. Sign-in is locked for a few minutes.', LOCK_MINUTES * 60);
    }

    await this.prisma.memberAuthThrottle.update({
      where: { key },
      data: {
        requestCount: count + 1,
        lastRequestAt: new Date(now),
        ...(windowExpired ? { windowStart: new Date(now) } : {}),
      },
    });
  }

  /** Per-IP cap across code requests and verifications. */
  async registerIpRequest(ip: string): Promise<void> {
    const key = ipThrottleKey(ip);
    const row = await this.row(key);
    const now = Date.now();
    const windowExpired = now - row.windowStart.getTime() > HOUR_MS;
    const count = windowExpired ? 0 : row.requestCount;
    if (count >= MAX_REQUESTS_PER_IP_PER_HOUR) {
      throw tooMany(
        'TOO_MANY_REQUESTS',
        'Too many sign-in attempts from this network. Try again later.',
        Math.ceil((HOUR_MS - (now - row.windowStart.getTime())) / 1000),
      );
    }
    await this.prisma.memberAuthThrottle.update({
      where: { key },
      data: { requestCount: count + 1, ...(windowExpired ? { windowStart: new Date(now) } : {}) },
    });
  }

  /** Records a wrong code. Locks the key on the 5th in a row. */
  async registerFailure(key: string): Promise<{ locked: boolean; attemptsLeft: number }> {
    const row = await this.row(key);
    const failed = row.failedAttempts + 1;
    if (failed >= MAX_WRONG_CODES) {
      await this.prisma.memberAuthThrottle.update({
        where: { key },
        data: { failedAttempts: 0, lockedUntil: new Date(Date.now() + LOCK_MINUTES * 60 * 1000) },
      });
      return { locked: true, attemptsLeft: 0 };
    }
    await this.prisma.memberAuthThrottle.update({ where: { key }, data: { failedAttempts: failed } });
    return { locked: false, attemptsLeft: MAX_WRONG_CODES - failed };
  }

  async registerSuccess(key: string): Promise<void> {
    await this.prisma.memberAuthThrottle.updateMany({ where: { key }, data: { failedAttempts: 0 } });
  }

  /** Front desk "Unlock": clears the lock and all counters. */
  async unlock(key: string): Promise<void> {
    await this.prisma.memberAuthThrottle.updateMany({
      where: { key },
      data: { lockedUntil: null, failedAttempts: 0, requestCount: 0, lastRequestAt: null },
    });
  }

  async lockedUntil(key: string): Promise<Date | null> {
    const row = await this.prisma.memberAuthThrottle.findUnique({ where: { key }, select: { lockedUntil: true } });
    return row?.lockedUntil && row.lockedUntil.getTime() > Date.now() ? row.lockedUntil : null;
  }

  /** True (and records it) if this key may send a help request now. */
  async claimHelpRequestSlot(key: string): Promise<boolean> {
    const row = await this.row(key);
    const cooldownMs = HELP_REQUEST_COOLDOWN_MINUTES * 60 * 1000;
    if (row.helpRequestedAt && Date.now() - row.helpRequestedAt.getTime() < cooldownMs) {
      return false;
    }
    await this.prisma.memberAuthThrottle.update({ where: { key }, data: { helpRequestedAt: new Date() } });
    return true;
  }
}
