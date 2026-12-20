import { BadRequestException, ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { OtpChannel, OtpPurpose, UserRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TRIAL_DAYS, toSubscriptionSummary } from '../billing/billing.constants';
import { BillingService } from '../billing/billing.service';
import { normalizePhone } from '../common/phone.util';
import { OTP_DEBUG_EXPOSE, OtpService } from './otp.service';
import { RegisterDto } from './dto/register.dto';
import { VerifyRegisterOtpDto } from './dto/verify-register-otp.dto';
import { ResendRegisterOtpDto } from './dto/resend-register-otp.dto';
import { LoginDto } from './dto/login.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { VerifyResetOtpDto } from './dto/verify-reset-otp.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { encryptSecret } from '../employees/credentials-crypto.util';
import { EmailService } from '../email/email.service';
import { AuthenticatedUser } from './decorators/current-user.decorator';
import { SelectBranchDto } from './dto/select-branch.dto';
import { resolveUserRole } from '../employees/employee-login.util';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SALT_ROUNDS = 10;

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private otp: OtpService,
    private jwt: JwtService,
    private config: ConfigService,
    private billingService: BillingService,
    private email: EmailService,
  ) {}

  /** Same key the owner's "view staff credentials" screen decrypts
   * with (EmployeesService.encryptionSecret) — duplicated here rather
   * than injecting EmployeesService to avoid a cross-module dependency
   * for one string. Keep both in sync if this fallback chain changes. */
  private encryptionSecret(): string {
    return (
      this.config.get<string>('CREDENTIALS_ENC_SECRET') ??
      this.config.get<string>('JWT_SECRET') ??
      'change-me-in-production'
    );
  }

  /** Step 1 of registration: create the org + a not-yet-verified user,
   * then send an OTP to both email and phone. */
  async register(dto: RegisterDto) {
    const phone = normalizePhone(dto.phone);
    const existing = await this.prisma.user.findFirst({
      where: { OR: [{ email: dto.email }, { phone } ] },
    });
    if (existing) {
      throw new ConflictException('An account with this email or phone already exists.');
    }

    const passwordHash = await bcrypt.hash(dto.password, SALT_ROUNDS);

    const user = await this.prisma.user.create({
      data: {
        name: dto.ownerName,
        email: dto.email,
        phone,
        password: passwordHash,
        organization: {
          create: {
            name: dto.organizationName,
            ownerName: dto.ownerName,
            email: dto.email,
            phone,
            // No tier is chosen at signup. The org is created with
            // subscriptionTier left unset (null); planSelectionGuard
            // forces the first post-verification navigation to
            // /select-plan, and only BillingService.selectTrialPlan
            // (called from that page) ever assigns a tier, scoping the
            // free trial to it from that point on.
            // Starts NOT_ACTIVE — flipped to ACTIVE once both the
            // email and phone OTPs are verified below.
          },
        },
      },
    });

    const [emailOtp, phoneOtp] = await Promise.all([
      this.otp.issue(user.organizationId, user.id, OtpPurpose.SIGNUP, OtpChannel.EMAIL, dto.email),
      this.otp.issue(user.organizationId, user.id, OtpPurpose.SIGNUP, OtpChannel.PHONE, dto.phone),
    ]);

    // TEMPORARY, TESTING-ONLY — see OTP_DEBUG_EXPOSE in otp.service.ts.
    // Remove this spread once a real SMS/email provider is integrated.
    return { userId: user.id, ...(OTP_DEBUG_EXPOSE ? { debugOtp: { email: emailOtp, phone: phoneOtp } } : {}) };
  }

  /** Step 2 of registration: verify both the email and phone OTP.
   * Both must be correct — matching the Angular signup flow, which
   * collects both codes on one screen before proceeding. */
  async verifyRegisterOtp(dto: VerifyRegisterOtpDto) {
    const user = await this.prisma.user.findUnique({ where: { email: dto.email } });
    if (!user) {
      throw new BadRequestException('No pending registration found for this email.');
    }

    const [emailOk, phoneOk] = await Promise.all([
      this.otp.verify(user.id, OtpPurpose.SIGNUP, OtpChannel.EMAIL, dto.emailOtp),
      this.otp.verify(user.id, OtpPurpose.SIGNUP, OtpChannel.PHONE, dto.phoneOtp),
    ]);

    if (!emailOk || !phoneOk) {
      throw new BadRequestException('One or both verification codes are invalid or expired.');
    }

    // Starts the 30-day free trial the moment the org actually
    // becomes usable (both OTPs verified) — not at raw signup, so an
    // abandoned/never-verified registration never burns trial time.
    // See billing.constants.ts (TRIAL_DAYS) and BillingService for how
    // this interacts with the dashboard countdown and the login-time
    // expiry check.
    const trialEndsAt = new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000);

    const [, organization] = await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: user.id },
        data: { emailVerifiedAt: new Date(), phoneVerifiedAt: new Date() },
      }),
      this.prisma.organization.update({
        where: { id: user.organizationId },
        data: { status: 'ACTIVE', subscriptionStatus: 'TRIALING', trialEndsAt, currentPeriodEnd: trialEndsAt },
      }),
    ]);

    // Fire-and-forget, same fail-soft contract as every other
    // EmailService call site — a delivery hiccup must never block
    // registration completing. This is genuinely once-ever per org:
    // verifyRegisterOtp only reaches here after BOTH OTPs check out,
    // so an abandoned/never-verified signup never triggers it.
    void this.email.sendWelcomeEmail(user.email, user.name, organization.name);

    return await this.issueToken(user.id, user.email, user.organizationId, user.role, user.branchId, user.employeeId);
  }

  /** Re-sends both OTPs for a pending (not-yet-verified) registration.
   * Issuing a new code doesn't invalidate the old one server-side — the
   * OTP lookup always uses the most recently issued code, so only the
   * latest one issued (email or SMS) will actually work. */
  async resendRegisterOtp(dto: ResendRegisterOtpDto) {
    const user = await this.prisma.user.findUnique({ where: { email: dto.email } });
    if (!user) {
      throw new BadRequestException('No pending registration found for this email.');
    }
    if (user.emailVerifiedAt && user.phoneVerifiedAt) {
      throw new BadRequestException('This account is already verified — please log in instead.');
    }

    const [emailOtp, phoneOtp] = await Promise.all([
      this.otp.issue(user.organizationId, user.id, OtpPurpose.SIGNUP, OtpChannel.EMAIL, user.email),
      this.otp.issue(user.organizationId, user.id, OtpPurpose.SIGNUP, OtpChannel.PHONE, user.phone),
    ]);

    // TEMPORARY, TESTING-ONLY — see OTP_DEBUG_EXPOSE in otp.service.ts.
    // Remove this spread once a real SMS/email provider is integrated.
    return {
      message: 'New verification codes have been sent.',
      ...(OTP_DEBUG_EXPOSE ? { debugOtp: { email: emailOtp, phone: phoneOtp } } : {}),
    };
  }

  async login(dto: LoginDto) {
    const user = await this.findByIdentifier(dto.identifier);
    if (!user) {
      throw new UnauthorizedException('Invalid credentials.');
    }

    const passwordOk = await bcrypt.compare(dto.password, user.password);
    if (!passwordOk) {
      throw new UnauthorizedException('Invalid credentials.');
    }

    const orgActive = user.organization?.status === 'ACTIVE';
    if (!user.emailVerifiedAt || !user.phoneVerifiedAt || !orgActive) {
      // Distinguish this from a plain "wrong password" 401 so the
      // frontend can send the user straight to the OTP screen instead
      // of just showing an error.
      throw new UnauthorizedException({
        message: 'Please verify your email and phone before logging in.',
        requiresVerification: true,
        email: user.email,
      });
    }

    // "Remember me" unchecked → session expires in 30 minutes.
    // "Remember me" checked → session expires in 30 days.
    const expiresIn = dto.rememberMe ? '30d' : '30m';

    // Most logins have exactly one Employee record (or none, for the
    // Owner) — `sharedEmployees` is only non-empty once an admin has
    // explicitly linked a SECOND branch's employee record to this same
    // login (see Employee.loginUserId's doc comment / EmployeesService
    // .create's sameOrgLoginConflict handling). Checked as its own
    // cheap query that returns [] for every ordinary login, so this
    // adds negligible overhead to the common case and changes nothing
    // about it.
    const sharedEmployees = await this.prisma.employee.findMany({
      where: { loginUserId: user.id },
      include: { branch: { select: { location: true } } },
    });
    if (sharedEmployees.length > 0) {
      const primaryEmployee = user.employeeId
        ? await this.prisma.employee.findUnique({
            where: { id: user.employeeId },
            include: { branch: { select: { location: true } } },
          })
        : null;
      const options = [primaryEmployee, ...sharedEmployees].filter(
        (e): e is NonNullable<typeof e> => e !== null,
      );
      // Short-lived, purpose-tagged token — proves the password was
      // already checked, without yet granting a real session. Expiry
      // is deliberately tight (this is just the gap between the two
      // login screens, not a real session).
      const selectionToken = this.jwt.sign(
        { sub: user.id, purpose: 'branch-select' },
        { expiresIn: '5m' },
      );
      return {
        requiresBranchSelection: true,
        selectionToken,
        options: options.map((e) => ({ employeeId: e.id, branchName: e.branch.location, role: e.role })),
      };
    }

    const token = await this.issueToken(user.id, user.email, user.organizationId, user.role, user.branchId, user.employeeId, expiresIn);
    // Subscription summary rides along in the login response itself —
    // per the explicit requirement that expiry be checked fresh "in
    // login response", not just discovered later from a failed write.
    // See JwtStrategy.validate() for the equally-fresh per-request
    // check that actually blocks actions once this is expired.
    // ensureTrialStarted backfills trialEndsAt for any org that
    // reached TRIALING before that column existed (or was seeded
    // directly) — otherwise the countdown has nothing to count from.
    const org = await this.billingService.ensureTrialStarted(user.organizationId);
    return { ...token, subscription: toSubscriptionSummary(org) };
  }

  /** Step 2 of a multi-branch login (see login()'s `sharedEmployees`
   * branch above) — verifies the short-lived selection token, confirms
   * the chosen employee really does belong to that same login (either
   * as its own primary employee, or one that explicitly linked its
   * login here), and only THEN issues the real session token, scoped
   * to that employee's own branchId/role — not the User row's stored
   * ones, which only ever reflect the FIRST (primary) employee. */
  async selectBranch(dto: SelectBranchDto) {
    let payload: { sub: string; purpose: string };
    try {
      payload = this.jwt.verify(dto.selectionToken);
    } catch {
      throw new UnauthorizedException('This branch selection has expired — please log in again.');
    }
    if (payload.purpose !== 'branch-select') {
      throw new UnauthorizedException('Invalid selection token.');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      include: { organization: true },
    });
    if (!user) {
      throw new UnauthorizedException('Invalid credentials.');
    }

    const employee = await this.prisma.employee.findFirst({
      where: {
        id: dto.employeeId,
        OR: [{ id: user.employeeId ?? '__none__' }, { loginUserId: user.id }],
      },
    });
    if (!employee) {
      throw new UnauthorizedException('That branch does not belong to this login.');
    }

    const userRole = resolveUserRole(employee.role);
    const token = await this.issueToken(user.id, user.email, user.organizationId, userRole, employee.branchId, employee.id);
    const org = await this.billingService.ensureTrialStarted(user.organizationId);
    return { ...token, subscription: toSubscriptionSummary(org) };
  }

  /** Step 1 of forgot-password: look up by email or phone, send one OTP
   * to whichever channel the identifier matched. */
  async forgotPassword(dto: ForgotPasswordDto) {
    const user = await this.findByIdentifier(dto.identifier);
    // Deliberately don't reveal whether the account exists — respond
    // the same way either way, only send if it does.
    let code: string | undefined;
    if (user) {
      const channel = EMAIL_PATTERN.test(dto.identifier) ? OtpChannel.EMAIL : OtpChannel.PHONE;
      code = await this.otp.issue(user.organizationId, user.id, OtpPurpose.PASSWORD_RESET, channel, dto.identifier);
    }
    // TEMPORARY, TESTING-ONLY — see OTP_DEBUG_EXPOSE in otp.service.ts.
    // Remove this spread once a real SMS/email provider is integrated.
    // Only present when `user` was found, same as the real send — this
    // still doesn't leak account existence to a caller with the flag off.
    return {
      message: 'If that account exists, a verification code has been sent.',
      ...(OTP_DEBUG_EXPOSE && code ? { debugOtp: code } : {}),
    };
  }

  /** Re-sends the password-reset OTP — same silent-either-way behavior
   * as forgotPassword itself (never reveals whether the account
   * exists), and the same "latest issued code wins" semantics as
   * OtpService.verify. Mirrors register/resend-otp for registration. */
  async resendResetOtp(dto: ForgotPasswordDto) {
    const user = await this.findByIdentifier(dto.identifier);

    let code: string | undefined;
    if (user) {
      const channel = EMAIL_PATTERN.test(dto.identifier) ? OtpChannel.EMAIL : OtpChannel.PHONE;
      code = await this.otp.issue(user.organizationId, user.id, OtpPurpose.PASSWORD_RESET, channel, dto.identifier);
    }

    // TEMPORARY, TESTING-ONLY — see OTP_DEBUG_EXPOSE in otp.service.ts.
    // Remove this spread once a real SMS/email provider is integrated.
    return {
      message: 'If that account exists, a new verification code has been sent.',
      ...(OTP_DEBUG_EXPOSE && code ? { debugOtp: code } : {}),
    };
  }

  /** Step 2: check (but don't consume) the reset OTP, so the user can
   * move on to the "set new password" screen. */
  async verifyResetOtp(dto: VerifyResetOtpDto) {
    const user = await this.findByIdentifier(dto.identifier);
    if (!user) {
      throw new BadRequestException('Invalid or expired code.');
    }

    const channel = EMAIL_PATTERN.test(dto.identifier) ? OtpChannel.EMAIL : OtpChannel.PHONE;
    const ok = await this.otp.verify(user.id, OtpPurpose.PASSWORD_RESET, channel, dto.otp, { consume: false });
    if (!ok) {
      throw new BadRequestException('Invalid or expired code.');
    }

    return { message: 'Code verified.' };
  }

  /** Step 3: re-verify (consuming this time) and set the new password —
   * matches the frontend's strong-password rule, enforced again here
   * via ResetPasswordDto's @Matches. */
  async resetPassword(dto: ResetPasswordDto) {
    const user = await this.findByIdentifier(dto.identifier);
    if (!user) {
      throw new BadRequestException('Invalid or expired code.');
    }

    const channel = EMAIL_PATTERN.test(dto.identifier) ? OtpChannel.EMAIL : OtpChannel.PHONE;
    const ok = await this.otp.verify(user.id, OtpPurpose.PASSWORD_RESET, channel, dto.otp, { consume: true });
    if (!ok) {
      throw new BadRequestException('Invalid or expired code.');
    }

    const passwordHash = await bcrypt.hash(dto.newPassword, SALT_ROUNDS);
    // Also refresh the reversible copy (passwordEnc) that the owner's
    // "view staff login credentials" screen decrypts — otherwise a
    // self-service reset silently desyncs it from the real (bcrypt)
    // password forever, and that screen keeps showing the old one.
    // Only staff logins (created via EmployeesService.createLogin) have
    // passwordEnc set at all; an owner's own account never does, so
    // this is skipped for owners rather than writing a bogus value.
    const passwordEnc = user.passwordEnc ? encryptSecret(dto.newPassword, this.encryptionSecret()) : undefined;
    await this.prisma.user.update({
      where: { id: user.id },
      data: { password: passwordHash, ...(passwordEnc ? { passwordEnc } : {}) },
    });

    return { message: 'Password updated.' };
  }

  /** The logged-in user's own basic profile — name/branch/employee link
   * — always readable regardless of the permission matrix (it's just
   * your own record, same reasoning as PermissionsService.getForRole
   * being "mine" not the full matrix). Used by screens like Leads to
   * default "assigned to" / "branch" to the current user without
   * needing to call the Branches/Employees endpoints, which a
   * screen-scoped staff login may not have read access to. */
  async getMe(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        branch: { select: { id: true, location: true } },
        employee: { select: { id: true, name: true } },
      },
    });
    if (!user) {
      throw new UnauthorizedException('Session user no longer exists.');
    }
    // See the same backfill call/comment in login() above.
    const org = await this.billingService.ensureTrialStarted(user.organizationId);
    return {
      userId: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      branchId: user.branchId,
      branch: user.branch,
      employeeId: user.employeeId,
      employeeName: user.employee?.name ?? null,
      // Powers the dashboard's plan-name + expiry-countdown widget for
      // every page load, not just right after login.
      subscription: toSubscriptionSummary(org),
    };
  }

  private findByIdentifier(identifier: string) {
    // Includes the linked Organization so login() can double-check its
    // status alongside the user's own emailVerifiedAt/phoneVerifiedAt.
    if (EMAIL_PATTERN.test(identifier)) {
      return this.prisma.user.findUnique({ where: { email: identifier }, include: { organization: true } });
    }

    // Phone lookups try every plausible stored form of the same real
    // number, not just normalizePhone()'s plain "strip non-digits"
    // output. A staff login's User.phone is the auto-generated
    // password (see EmployeesService.createLogin), which is the
    // *Employee* record's phone digits verbatim — with or without a
    // leading country code depending on how that was originally typed
    // in — so a bare 10-digit identifier here must also match a
    // 91-prefixed stored value, and vice versa. Without this, login
    // and forgot-password/reset silently operate on "no such user"
    // (this method returns null, and the account-enumeration-safe
    // callers like forgotPassword report success either way) whenever
    // the typed form doesn't byte-for-byte match what happened to get
    // stored, which looks exactly like "reset succeeded but the new
    // password doesn't work" from the outside.
    const bareDigits = normalizePhone(identifier);
    const candidates = new Set<string>([bareDigits]);
    if (bareDigits.length === 10) {
      candidates.add(`91${bareDigits}`);
    } else if (bareDigits.length === 12 && bareDigits.startsWith('91')) {
      candidates.add(bareDigits.slice(2));
    }

    return this.prisma.user.findFirst({
      where: { phone: { in: Array.from(candidates) } },
      include: { organization: true },
    });
  }

  /** Mints a fresh JWT and, in the same call, a fresh `sid` for this
   * login — persisted as the user's `currentSessionId` and embedded in
   * the token. JwtStrategy checks the two match on every subsequent
   * request, so issuing a new one here immediately invalidates
   * whatever token this user had out on any other device (enforces
   * "one device per login at a time"). */
  private async issueToken(
    userId: string,
    email: string,
    organizationId: string,
    role: UserRole,
    branchId: string | null,
    employeeId: string | null,
    expiresIn = '30m',
  ) {
    const sessionId = randomUUID();
    await this.prisma.user.update({
      where: { id: userId },
      data: { currentSessionId: sessionId },
    });
    const accessToken = this.jwt.sign(
      { sub: userId, email, organizationId, role, branchId, employeeId, sid: sessionId },
      { expiresIn },
    );
    return { accessToken };
  }

  /** Silently reissues a fresh 30-minute token for an already-valid
   * session — the backend half of the "keep working" session-timeout
   * warning (see session-keepalive.service.ts on the frontend). Reuses
   * the SAME `sid` the caller's current token carries rather than
   * minting a new one the way issueToken does at login: a login always
   * invalidates every other device's token on purpose (one device at a
   * time), but a refresh is just this same device/tab renewing its own
   * session — if it minted a new sid here, the very next request from
   * another tab of this same login (or a background tab mid-refresh)
   * would come back "signed in on another device", which would be
   * wrong. Deliberately always 30m regardless of how the original
   * token was issued — "remember me" (30d) sessions never get close
   * enough to expiry for the frontend's idle-timeout tracker to ever
   * call this, so there's nothing to special-case here. */
  async refreshToken(user: AuthenticatedUser) {
    if (!user.sid) {
      // A token minted before `sid` existed, or somehow missing it —
      // JwtStrategy would already reject these as SESSION_REPLACED on
      // every other request, so this is just the same rejection here
      // for consistency rather than silently minting a working sid for
      // an otherwise-already-invalid session.
      throw new UnauthorizedException('Session is invalid — please log in again.');
    }
    const accessToken = this.jwt.sign(
      {
        sub: user.userId,
        email: user.email,
        organizationId: user.organizationId,
        role: user.role,
        branchId: user.branchId,
        employeeId: user.employeeId,
        sid: user.sid,
      },
      { expiresIn: '30m' },
    );
    return { accessToken };
  }

  /** Clears this user's `currentSessionId` so their just-logged-out
   * token can't be used again even before it naturally expires (and so
   * it doesn't look like a "replaced elsewhere" kickout if they log
   * back in from the same device). Called from the frontend's own
   * logout action — see AuthController.logout. */
  async logout(userId: string): Promise<void> {
    await this.prisma.user.update({
      where: { id: userId },
      data: { currentSessionId: null },
    });
  }
}
