import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import { RolesService } from '../roles/roles.service';
import { BillingService } from '../billing/billing.service';
import { CreateEmployeeDto } from './dto/create-employee.dto';
import { UpdateEmployeeDto } from './dto/update-employee.dto';
import { CreateEmployeeActivityDto } from './dto/create-employee-activity.dto';
import { SalaryComponentDto } from './dto/salary-component.dto';
import { buildBaseUsername, passwordFromPhone, resolveUserRole, withSuffix } from './employee-login.util';
import { decryptSecret, encryptSecret } from './credentials-crypto.util';
import { parseCsv, rowsToObjects } from '../common/csv.util';
import { S3Service } from '../uploads/s3.service';
import { UploadEmployeeDocumentDto } from './dto/upload-employee-document.dto';

const IMPORT_ROW_CAP = 1000;
const STATUSES = ['ACTIVE', 'INACTIVE'];
// Every org starts with these four job titles seeded (see
// ensureJobTitlesSeeded) — an org can add more of its own from there.
const DEFAULT_JOB_TITLES = ['Manager', 'Trainer', 'Front Desk', 'Other'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const BRANCH_SELECT = { id: true, location: true };
const SALT_ROUNDS = 10;

// Every employee is login-eligible now, whatever their job title —
// the three names below (matched case-insensitively) map to a named
// role in the Role Permissions matrix; anything else (a custom title,
// or "Other") falls back to the generic STAFF role, which is also a
// row in that matrix (seeded true/true by default, like every other
// role) so these employees can be granted access on every screen
// instead of being stuck with whatever a hardcoded default would be.
export interface EmployeeListFilters {
  branchId?: string;
  role?: string;
  status?: string;
  search?: string;
}

@Injectable()
export class EmployeesService {
  constructor(
    private prisma: PrismaService,
    private rolesService: RolesService,
    private config: ConfigService,
    private billingService: BillingService,
    private s3: S3Service,
  ) {}

  /** Confirms an employee belongs to this org before any document
   * operation touches it — same NotFoundException-on-mismatch pattern
   * used everywhere else in this service. */
  private async assertEmployeeInOrg(organizationId: string, employeeId: string) {
    const employee = await this.prisma.employee.findFirst({ where: { id: employeeId, organizationId } });
    if (!employee) {
      throw new NotFoundException('Employee not found.');
    }
    return employee;
  }

  async listDocuments(organizationId: string, employeeId: string) {
    await this.assertEmployeeInOrg(organizationId, employeeId);
    return this.prisma.employeeDocument.findMany({
      where: { employeeId },
      select: { id: true, type: true, fileName: true, mimeType: true, uploadedAt: true },
      orderBy: { uploadedAt: 'asc' },
    });
  }

  /** Uploads a document for this employee — if one of this type already
   * exists it's replaced (old S3 object deleted best-effort, same row
   * updated in place) rather than creating a second row, since the
   * unique (employeeId, type) constraint means there can only ever be
   * one. */
  async uploadDocument(organizationId: string, employeeId: string, dto: UploadEmployeeDocumentDto) {
    await this.assertEmployeeInOrg(organizationId, employeeId);

    const existing = await this.prisma.employeeDocument.findUnique({
      where: { employeeId_type: { employeeId, type: dto.type } },
    });

    const { key, mimeType } = await this.s3.uploadEmployeeDocument(employeeId, dto.fileDataUrl);

    const saved = await this.prisma.employeeDocument.upsert({
      where: { employeeId_type: { employeeId, type: dto.type } },
      create: { employeeId, type: dto.type, fileKey: key, fileName: dto.fileName, mimeType },
      update: { fileKey: key, fileName: dto.fileName, mimeType },
      select: { id: true, type: true, fileName: true, mimeType: true, uploadedAt: true },
    });

    if (existing) {
      await this.s3.deleteObject(existing.fileKey);
    }
    return saved;
  }

  /** Streams a document's raw bytes back for EmployeesController's
   * download/view endpoint — the backend fetches with its own S3
   * credentials, so the client never sees (or needs) a bucket URL. */
  async getDocumentFile(organizationId: string, employeeId: string, documentId: string) {
    await this.assertEmployeeInOrg(organizationId, employeeId);
    const doc = await this.prisma.employeeDocument.findFirst({ where: { id: documentId, employeeId } });
    if (!doc) {
      throw new NotFoundException('Document not found.');
    }
    const { buffer } = await this.s3.getObjectBuffer(doc.fileKey);
    return { buffer, mimeType: doc.mimeType, fileName: doc.fileName };
  }

  async removeDocument(organizationId: string, employeeId: string, documentId: string): Promise<void> {
    await this.assertEmployeeInOrg(organizationId, employeeId);
    const doc = await this.prisma.employeeDocument.findFirst({ where: { id: documentId, employeeId } });
    if (!doc) {
      throw new NotFoundException('Document not found.');
    }
    await this.prisma.employeeDocument.delete({ where: { id: documentId } });
    await this.s3.deleteObject(doc.fileKey);
  }

  /** Same fallback chain as JwtStrategy — reuses JWT_SECRET rather than
   * requiring a brand-new env var, since this is dev-friendly and the
   * two secrets don't need to be independently rotated for this app's
   * threat model. Set CREDENTIALS_ENC_SECRET explicitly in production
   * if you want them separate. */
  private encryptionSecret(): string {
    return (
      this.config.get<string>('CREDENTIALS_ENC_SECRET') ??
      this.config.get<string>('JWT_SECRET') ??
      'change-me-in-production'
    );
  }

  /** Same tenant-isolation pattern as LeadsService.assertBranchInOrg. */
  private async assertBranchInOrg(organizationId: string, branchId: string) {
    const branch = await this.prisma.branch.findFirst({ where: { id: branchId, organizationId } });
    if (!branch) {
      throw new NotFoundException('Branch not found.');
    }
  }

  /** Generates a unique username by trying the base form, then
   * appending 1, 2, 3... on collision (see employee-login.util). */
  private async generateUniqueUsername(name: string, dateOfBirth: Date, organizationName: string): Promise<string> {
    const base = buildBaseUsername(name, dateOfBirth, organizationName);
    let candidate = base;
    let suffix = 0;
    // Bounded loop — a runaway collision chain would indicate something
    // else is wrong, not a legitimate case to loop forever on.
    while (suffix < 1000) {
      const existing = await this.prisma.user.findUnique({ where: { email: candidate } });
      if (!existing) {
        return candidate;
      }
      suffix += 1;
      candidate = withSuffix(base, suffix);
    }
    throw new ConflictException('Could not generate a unique username — please try again.');
  }

  /** A phone number must be unique per branch (two employees at the
   * same branch sharing a login-generating number would collide the
   * moment either one gets a login, and make attendance/payroll lookup
   * by phone ambiguous) but the SAME number is fine for employees at
   * DIFFERENT branches of the same org — e.g. family members on one
   * phone who each work at a different location. Counts every
   * employee regardless of status (ACTIVE/INACTIVE/...), so an old
   * terminated employee's number still blocks reuse in that branch
   * rather than silently freeing up — same spirit as keeping their
   * historical payroll/attendance records intact elsewhere.
   * `excludeEmployeeId` lets update() check without tripping over the
   * employee's own existing row. */
  private async assertPhoneAvailableInBranch(
    organizationId: string,
    branchId: string,
    phone: string,
    excludeEmployeeId?: string,
  ): Promise<void> {
    const existing = await this.prisma.employee.findFirst({
      where: {
        organizationId,
        branchId,
        phone,
        ...(excludeEmployeeId ? { id: { not: excludeEmployeeId } } : {}),
      },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException('An employee with this phone number already exists in this branch.');
    }
  }

  /** Defense-in-depth behind the Date of Birth picker's own
   * nzDisabledDate (employee-form-modal.component.ts) — a direct API
   * call (or a future client) could still send a future date, so the
   * server is the one place this is actually enforced. Allows today
   * itself, same as the picker. */
  private assertNotFutureDate(value: string, label: string): void {
    const endOfToday = new Date();
    endOfToday.setHours(23, 59, 59, 999);
    if (new Date(value).getTime() > endOfToday.getTime()) {
      throw new BadRequestException(`${label} cannot be in the future.`);
    }
  }

  /** Looks up whether this org already has a LOGIN (a `User` row,
   * reached either the normal way via `User.employeeId`, or shared via
   * another employee's `loginUserId` — see the schema doc comments)
   * using the exact phone digits a new employee's login would also
   * use. Returns enough to show the admin "this number already has a
   * login for <name> at <branch> — same person?" instead of a flat
   * error. Scoped to THIS org only — see findLoginConflictAnyOrg below
   * for the different-org case, which gets a plainer message and no
   * employee/branch detail (another org's data isn't this admin's to
   * see). */
  private async findSameOrgLoginConflict(
    organizationId: string,
    phone: string,
  ): Promise<{ userId: string; employeeName: string; branchName: string } | null> {
    const candidatePassword = passwordFromPhone(phone);
    if (!candidatePassword) return null;
    const existingUser = await this.prisma.user.findFirst({
      where: { organizationId, phone: candidatePassword },
      include: { employee: { include: { branch: { select: { location: true } } } } },
    });
    if (!existingUser || !existingUser.employee) return null;
    return {
      userId: existingUser.id,
      employeeName: existingUser.employee.name,
      branchName: existingUser.employee.branch.location,
    };
  }

  /** Same phone-digits lookup as findSameOrgLoginConflict, but across
   * EVERY organization — used only once that one has already come
   * back empty, to turn what would otherwise be a raw Postgres unique-
   * constraint error (P2002, surfaced as a generic "already used by
   * another account") into one clear, deliberately non-specific
   * message instead. Never reveals which organization, or whether the
   * other account is an Owner or a staff login — that's someone else's
   * private business data, and isn't needed to resolve this (the fix
   * is always "use a different number" either way). */
  private async phoneHasLoginElsewhere(phone: string): Promise<boolean> {
    const candidatePassword = passwordFromPhone(phone);
    if (!candidatePassword) return false;
    const existingUser = await this.prisma.user.findFirst({ where: { phone: candidatePassword }, select: { id: true } });
    return !!existingUser;
  }

  async create(organizationId: string, dto: CreateEmployeeDto) {
    await this.assertBranchInOrg(organizationId, dto.branchId);
    await this.assertPhoneAvailableInBranch(organizationId, dto.branchId, dto.phone);
    if (dto.dateOfBirth) {
      this.assertNotFutureDate(dto.dateOfBirth, 'Date of birth');
    }

    // Employee records are plan-gated the same way branches/members
    // already are (see BranchesService.create, MembersService.create)
    // — counts every employee record regardless of status or whether
    // it has a login, same "simple count" rule used everywhere else.
    const existingCount = await this.prisma.employee.count({ where: { organizationId } });
    const limits = await this.billingService.effectiveLimits(organizationId);
    if (existingCount >= limits.maxEmployees) {
      throw new ForbiddenException(`Your current plan allows up to ${limits.maxEmployees} employees. Upgrade to add more.`);
    }

    // `linkExistingLoginUserId` is how the frontend says "yes, same
    // person, share that login" after the admin confirms it in the
    // dialog triggered by the conflict below — it's never inferred
    // from the phone number matching alone, since two DIFFERENT
    // people at different branches are also allowed to share a phone
    // (see assertPhoneAvailableInBranch's doc comment). When set, we
    // skip generating a whole new login entirely (no DOB/username
    // needed) and just link this new employee record to that existing
    // one. Re-derived here (not trusted as-is) so a caller can't link
    // to an arbitrary user id — it must be the SAME conflict this
    // exact phone number would surface right now, in this same org.
    let linkToUserId: string | undefined;
    if (dto.createLogin && dto.linkExistingLoginUserId) {
      const conflict = await this.findSameOrgLoginConflict(organizationId, dto.phone);
      if (!conflict || conflict.userId !== dto.linkExistingLoginUserId) {
        throw new ConflictException('That login no longer matches this phone number — please recheck and try again.');
      }
      linkToUserId = conflict.userId;
    } else if (dto.createLogin) {
      const conflict = await this.findSameOrgLoginConflict(organizationId, dto.phone);
      if (conflict) {
        throw new ConflictException({
          message: `This phone number already has a login — ${conflict.employeeName} at ${conflict.branchName}. Is this the same person getting access to a second branch?`,
          sameOrgLoginConflict: true,
          existingUserId: conflict.userId,
          existingEmployeeName: conflict.employeeName,
          existingBranchName: conflict.branchName,
        });
      }
      if (await this.phoneHasLoginElsewhere(dto.phone)) {
        throw new ConflictException('This phone number is already registered in a different organization. Please use a different number for this employee.');
      }
    }

    if (dto.createLogin && !linkToUserId && !dto.dateOfBirth) {
      throw new BadRequestException('Date of birth is required to create a login.');
    }

    // Any job title typed here — including a brand-new one — joins the
    // org's managed list for next time (see ensureJobTitle); CSV import
    // goes through this same path via bulkCreate() -> create().
    const role = dto.role ?? 'OTHER';
    await this.ensureJobTitle(organizationId, role);

    // Employee insert and (optional) login creation happen in one
    // transaction — see createLoginForEmployeeTx's doc comment for why:
    // without this, a phone number that collides with an existing
    // User.phone would fail only the login half, while the Employee
    // row underneath it had already been committed and silently stuck
    // around with no login, surfacing to the admin as "duplicate phone"
    // error that didn't actually stop anything from being saved.
    const { employee, login } = await this.prisma.$transaction(async (tx) => {
      const employee = await tx.employee.create({
        data: {
          organizationId,
          branchId: dto.branchId,
          name: dto.name,
          phone: dto.phone,
          email: dto.email,
          photoUrl: dto.photoUrl,
          role,
          designation: dto.designation,
          joinDate: new Date(dto.joinDate),
          dateOfBirth: dto.dateOfBirth ? new Date(dto.dateOfBirth) : undefined,
          basicPay: dto.basicPay,
          // Second-branch-same-person case — see linkToUserId above.
          // Never set alongside createLogin's own User row (mutually
          // exclusive — createLoginForEmployeeTx below is only called
          // when this ISN'T set).
          loginUserId: linkToUserId,
          // New employees start with an empty salary structure (no
          // role/branch template — see the SalaryComponent model comment)
          // unless the caller already sent a list (e.g. CSV import never
          // does, but a future "copy" convenience could). Checked for
          // length, not just presence: the Employees form always sends
          // `components: []` (never omits the field) when nothing was
          // added, and Prisma's nested `createMany` rejects an empty
          // `data` array — this used to surface as a hard error on
          // every single employee creation with no salary components,
          // even though "no components" is a perfectly normal case.
          salaryComponents: dto.components && dto.components.length > 0
            ? { createMany: { data: dto.components.map((c) => this.toSalaryComponentData(c)) } }
            : undefined,
        },
        include: { branch: { select: BRANCH_SELECT }, salaryComponents: true },
      });

      if (linkToUserId) {
        // Shared-login case — no new User row, nothing to return as
        // "login" (there's no new username/password to show the admin,
        // it's the SAME login as the other branch's employee record).
        return { employee, login: null };
      }

      if (!dto.createLogin) {
        return { employee, login: null };
      }

      const login = await this.createLoginForEmployeeTx(tx, organizationId, employee.id);
      return { employee, login };
    });

    return { employee, login };
  }

  /** Job titles: a per-org managed list (see the JobTitle model doc
   * comment) backing the Employees form's role dropdown. */

  async ensureJobTitlesSeeded(organizationId: string): Promise<void> {
    const count = await this.prisma.jobTitle.count({ where: { organizationId } });
    if (count > 0) return;
    await this.prisma.jobTitle.createMany({
      data: DEFAULT_JOB_TITLES.map((name) => ({ organizationId, name })),
      skipDuplicates: true,
    });
  }

  async listJobTitles(organizationId: string) {
    await this.ensureJobTitlesSeeded(organizationId);
    return this.prisma.jobTitle.findMany({ where: { organizationId }, orderBy: { name: 'asc' } });
  }

  /** Converts a validated SalaryComponentDto into Prisma create input.
   * mode PERCENT clamps percent to a sane 0-100 range (class-validator's
   * @IsNumberString only checks it parses as a number, not its range);
   * mode FLAT just requires a non-negative amount, independent of
   * basicPay, and leaves percent at 0. */
  private toSalaryComponentData(dto: SalaryComponentDto): Prisma.SalaryComponentCreateManyEmployeeInput {
    const mode = dto.mode ?? 'PERCENT';
    if (mode === 'FLAT') {
      const amount = Number(dto.amount);
      if (Number.isNaN(amount) || amount < 0) {
        throw new BadRequestException(`Salary component "${dto.name}" amount must be a positive number.`);
      }
      return { name: dto.name.trim(), type: dto.type, mode, percent: 0, amount };
    }
    const percent = Number(dto.percent);
    if (Number.isNaN(percent) || percent < 0 || percent > 100) {
      throw new BadRequestException(`Salary component "${dto.name}" percent must be between 0 and 100.`);
    }
    return { name: dto.name.trim(), type: dto.type, mode, percent };
  }

  /** Adds `name` to the org's job title list if it isn't there yet —
   * used both by the explicit "+ create new" action and silently
   * whenever create()/bulkCreate() sees a title that doesn't exist yet
   * (e.g. a CSV import), so the list always reflects every title
   * actually in use. */
  async ensureJobTitle(organizationId: string, name: string) {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new BadRequestException('Job title cannot be empty.');
    }
    await this.ensureJobTitlesSeeded(organizationId);
    return this.prisma.jobTitle.upsert({
      where: { organizationId_name: { organizationId, name: trimmed } },
      create: { organizationId, name: trimmed },
      update: {},
    });
  }

  /** Shared by create() (checkbox) and the standalone "create login for
   * an existing employee" action. Generates username/password, creates
   * the User row, and returns the plaintext credentials once so the
   * caller can show them to the admin — they're never retrievable again
   * after this (only the bcrypt hash is stored). */
  /** Standalone entry point (the Employees screen's "create login for
   * an existing employee" action) — wraps the tx-aware core in its own
   * single-statement transaction so a duplicate-phone failure here
   * can't leave anything half-applied either, even though there's only
   * one write involved today.
   *
   * Runs the SAME same-org / different-org phone-conflict checks as
   * create()'s checkbox path before touching anything — this is the
   * path that was missing them (see the schema/create() doc comments),
   * which is why those conflicts were surfacing here as a flat
   * "already used by another account" error instead of the clearer
   * messages/linking dialog. `linkExistingLoginUserId` is the same
   * escape hatch as create()'s: set once the admin has confirmed
   * "same person" on the dialog a sameOrgLoginConflict throw below
   * triggers, and it skips login generation entirely in favor of just
   * linking this employee to that existing login. */
  async createLoginForEmployee(organizationId: string, employeeId: string, linkExistingLoginUserId?: string) {
    const employee = await this.prisma.employee.findFirst({ where: { id: employeeId, organizationId } });
    if (!employee) {
      throw new NotFoundException('Employee not found.');
    }

    let linkToUserId: string | undefined;
    if (linkExistingLoginUserId) {
      const conflict = await this.findSameOrgLoginConflict(organizationId, employee.phone);
      if (!conflict || conflict.userId !== linkExistingLoginUserId) {
        throw new ConflictException('That login no longer matches this phone number — please recheck and try again.');
      }
      linkToUserId = conflict.userId;
    } else {
      const conflict = await this.findSameOrgLoginConflict(organizationId, employee.phone);
      if (conflict) {
        throw new ConflictException({
          message: `This phone number already has a login — ${conflict.employeeName} at ${conflict.branchName}. Is this the same person getting access to a second branch?`,
          sameOrgLoginConflict: true,
          existingUserId: conflict.userId,
          existingEmployeeName: conflict.employeeName,
          existingBranchName: conflict.branchName,
        });
      }
      if (await this.phoneHasLoginElsewhere(employee.phone)) {
        throw new ConflictException('This phone number is already registered in a different organization. Please use a different number for this employee.');
      }
    }

    if (linkToUserId) {
      await this.prisma.employee.update({ where: { id: employeeId }, data: { loginUserId: linkToUserId } });
      return null;
    }

    return this.prisma.$transaction((tx) => this.createLoginForEmployeeTx(tx, organizationId, employeeId));
  }

  /** The actual login-creation logic, parameterized on a Prisma client
   * so create() can run it inside the SAME transaction as the
   * employee insert that precedes it — see create()'s comment. Takes
   * `tx` rather than always using `this.prisma` so both callers share
   * one implementation instead of create() duplicating this. */
  private async createLoginForEmployeeTx(tx: Prisma.TransactionClient, organizationId: string, employeeId: string) {
    const employee = await tx.employee.findFirst({
      where: { id: employeeId, organizationId },
      include: { user: true, organization: { select: { name: true } } },
    });
    if (!employee) {
      throw new NotFoundException('Employee not found.');
    }
    if (employee.user) {
      throw new ConflictException('This employee already has a login.');
    }
    if (!employee.dateOfBirth) {
      throw new BadRequestException('Date of birth is required to create a login.');
    }
    const userRole = resolveUserRole(employee.role);

    const username = await this.generateUniqueUsername(employee.name, employee.dateOfBirth, employee.organization.name);
    const password = passwordFromPhone(employee.phone);
    if (!password) {
      throw new BadRequestException('This employee has no usable phone number to generate a password from.');
    }
    const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
    const passwordEnc = encryptSecret(password, this.encryptionSecret());

    // Seed the permission matrix ahead of the login existing, so the
    // very first request this account makes already has rows to check
    // against instead of racing the lazy-seed in RolesService.can.
    await this.rolesService.ensureSeeded(organizationId);

    try {
      await tx.user.create({
        data: {
          organizationId,
          employeeId: employee.id,
          branchId: employee.branchId,
          role: userRole,
          name: employee.name,
          email: username,
          phone: password, // digits-only phone, doubles as the User.phone identifier
          password: passwordHash,
          passwordEnc,
          // Admin-created staff logins are trusted immediately — no OTP
          // step, unlike the owner's self-service signup flow.
          emailVerifiedAt: new Date(),
          phoneVerifiedAt: new Date(),
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException(
          'Could not create a login — this phone number is already used by another account.',
        );
      }
      throw err;
    }

    return { username, password };
  }

  /** Owner-only — lets the owner look up a staff login's username and
   * password from the employee's detail screen at any time, not just
   * the one-time reveal right after creation. Gated on role here
   * (not the permission matrix, which only ever governs Trainer/
   * Manager/Front Desk) since this is sensitive regardless of what the
   * matrix says about the Employees screen. */
  async getCredentials(organizationId: string, employeeId: string, requestingUserRole: UserRole) {
    if (requestingUserRole !== UserRole.OWNER) {
      throw new ForbiddenException('Only the owner can view a staff login’s credentials.');
    }

    const employee = await this.prisma.employee.findFirst({
      where: { id: employeeId, organizationId },
      include: { user: true },
    });
    if (!employee) {
      throw new NotFoundException('Employee not found.');
    }
    if (!employee.user) {
      throw new NotFoundException('This employee has no login yet.');
    }
    if (!employee.user.passwordEnc) {
      // Logins created before this field existed have no recoverable
      // password — only their bcrypt hash. Retroactive reset (a future
      // "reset password" action) would be the way to give this employee
      // a viewable password again.
      throw new NotFoundException(
        'This login was created before passwords became recoverable — use "Reset password" to set a new one.',
      );
    }

    const password = decryptSecret(employee.user.passwordEnc, this.encryptionSecret());
    return { username: employee.user.email, password };
  }

  findAll(organizationId: string, filters: EmployeeListFilters) {
    return this.prisma.employee.findMany({
      where: {
        organizationId,
        ...(filters.branchId ? { branchId: filters.branchId } : {}),
        ...(filters.role ? { role: filters.role as any } : {}),
        ...(filters.status ? { status: filters.status as any } : {}),
        ...(filters.search
          ? {
              OR: [
                { name: { contains: filters.search, mode: 'insensitive' as const } },
                { phone: { contains: filters.search, mode: 'insensitive' as const } },
                { email: { contains: filters.search, mode: 'insensitive' as const } },
              ],
            }
          : {}),
      },
      include: {
        branch: { select: BRANCH_SELECT },
        activities: { orderBy: { createdAt: 'desc' }, take: 4 },
        user: { select: { id: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findOne(organizationId: string, id: string) {
    const employee = await this.prisma.employee.findFirst({
      where: { id, organizationId },
      include: {
        branch: { select: BRANCH_SELECT },
        activities: { orderBy: { createdAt: 'desc' } },
        user: { select: { id: true, email: true } },
        salaryComponents: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!employee) {
      throw new NotFoundException('Employee not found.');
    }
    return employee;
  }

  async update(organizationId: string, id: string, dto: UpdateEmployeeDto) {
    const employee = await this.prisma.employee.findFirst({
      where: { id, organizationId },
      include: { user: true, organization: { select: { name: true } } },
    });
    if (!employee) {
      throw new NotFoundException('Employee not found.');
    }

    if (dto.branchId && dto.branchId !== employee.branchId) {
      await this.assertBranchInOrg(organizationId, dto.branchId);
    }

    if (dto.dateOfBirth) {
      this.assertNotFutureDate(dto.dateOfBirth, 'Date of birth');
    }

    // Re-check uniqueness whenever the phone or the branch is changing
    // — either one can put this employee's number up against a
    // different branch's existing roster. Uses the DTO's phone/branch
    // when provided, otherwise the employee's current values, so e.g.
    // moving branches alone (phone untouched) still gets checked
    // against the destination branch's numbers.
    const targetBranchId = dto.branchId ?? employee.branchId;
    const targetPhone = dto.phone ?? employee.phone;
    if (dto.phone !== undefined || (dto.branchId && dto.branchId !== employee.branchId)) {
      await this.assertPhoneAvailableInBranch(organizationId, targetBranchId, targetPhone, employee.id);
    }

    if (dto.role) {
      await this.ensureJobTitle(organizationId, dto.role);
    }

    // ---- Login credential regeneration — see the wizard design doc
    // comment above createLoginForEmployee for the product reasoning.
    // Name/date-of-birth feed the auto-generated username; phone feeds
    // the auto-generated password (see employee-login.util.ts) — but
    // only at the moment a login is FIRST created. Nothing kept them
    // in sync after that, so editing any of the three for an employee
    // who already has a login silently left their username/password
    // pointing at stale values. This block detects exactly that case
    // and, rather than regenerating silently, requires the caller to
    // have already confirmed it (dto.confirmCredentialRegeneration) —
    // the frontend shows a blocking confirm dialog and retries with
    // that flag set once the admin accepts; declining blocks the WHOLE
    // save (nothing here, nothing else in this dto, commits) so there
    // is never a half-applied edit.
    const nameChanged = dto.name !== undefined && dto.name !== employee.name;
    const dobChanged =
      dto.dateOfBirth !== undefined &&
      (dto.dateOfBirth ? new Date(dto.dateOfBirth).getTime() : null) !== (employee.dateOfBirth?.getTime() ?? null);
    const phoneChanged = dto.phone !== undefined && dto.phone !== employee.phone;
    const nameOrDobChanged = nameChanged || dobChanged;

    let regeneratedLogin: { username: string; password: string | null } | null = null;

    if (employee.user && (nameOrDobChanged || phoneChanged)) {
      if (!dto.confirmCredentialRegeneration) {
        throw new ConflictException({
          message:
            "Changing this employee's name, date of birth, or phone will regenerate their login credentials. Confirm to proceed.",
          code: 'LOGIN_CREDENTIALS_AFFECTED',
          fields: [...(nameOrDobChanged ? ['name', 'dateOfBirth'] : []), ...(phoneChanged ? ['phone'] : [])].filter(
            (f, i, arr) => arr.indexOf(f) === i,
          ),
        });
      }

      const userUpdates: Prisma.UserUpdateInput = {};
      let newUsername = employee.user.email;
      let newPlainPassword: string | null = null;

      if (nameOrDobChanged) {
        const newDob = dto.dateOfBirth === undefined ? employee.dateOfBirth : dto.dateOfBirth ? new Date(dto.dateOfBirth) : null;
        if (!newDob) {
          throw new BadRequestException("This employee's date of birth is required to update their login.");
        }
        newUsername = await this.generateUniqueUsername(dto.name ?? employee.name, newDob, employee.organization.name);
        userUpdates.email = newUsername;
        userUpdates.name = dto.name ?? employee.name;
      }

      if (phoneChanged) {
        const password = passwordFromPhone(dto.phone!);
        if (!password) {
          throw new BadRequestException('This employee has no usable phone number to generate a password from.');
        }
        userUpdates.password = await bcrypt.hash(password, SALT_ROUNDS);
        userUpdates.passwordEnc = encryptSecret(password, this.encryptionSecret());
        userUpdates.phone = password; // digits-only phone doubles as the User.phone identifier — see createLoginForEmployee.
        newPlainPassword = password;
      }

      try {
        await this.prisma.user.update({ where: { id: employee.user.id }, data: userUpdates });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          throw new ConflictException(
            'Could not update this login — the new phone number is already used by another account.',
          );
        }
        throw err;
      }

      // Shows the WHOLE current login, not just what changed — if
      // only the username changed, the admin still sees the (still
      // valid, unchanged) password alongside it rather than half a
      // picture. Falls back to null for a pre-passwordEnc login (same
      // caveat as getCredentials above).
      const viewablePassword =
        newPlainPassword ?? (employee.user.passwordEnc ? decryptSecret(employee.user.passwordEnc, this.encryptionSecret()) : null);
      regeneratedLogin = { username: newUsername, password: viewablePassword };
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      // dto.components undefined -> leave the existing list untouched;
      // an empty array is a deliberate "clear everything" (see the DTO
      // doc comment) — both are distinct from "field not sent" here.
      if (dto.components) {
        await tx.salaryComponent.deleteMany({ where: { employeeId: id } });
      }

      return tx.employee.update({
        where: { id },
        data: {
          name: dto.name,
          phone: dto.phone,
          email: dto.email,
          branchId: dto.branchId,
          role: dto.role,
          designation: dto.designation,
          status: dto.status,
          joinDate: dto.joinDate ? new Date(dto.joinDate) : undefined,
          dateOfBirth: dto.dateOfBirth === undefined ? undefined : dto.dateOfBirth ? new Date(dto.dateOfBirth) : null,
          photoUrl: dto.photoUrl,
          basicPay: dto.basicPay === undefined ? undefined : dto.basicPay,
          // Same empty-array guard as create() above — an empty
          // `components` array (the form's "nothing added" case) must
          // behave like no components at all, not trip Prisma's nested
          // createMany rejecting a zero-length data array. The
          // deleteMany above still runs for dto.components (truthy
          // empty array included) so clearing every component by
          // saving with the list emptied out still works correctly.
          salaryComponents: dto.components && dto.components.length > 0
            ? { createMany: { data: dto.components.map((c) => this.toSalaryComponentData(c)) } }
            : undefined,
        },
        include: { branch: { select: BRANCH_SELECT }, salaryComponents: true },
      });
    });

    return { employee: updated, login: regeneratedLogin };
  }

  async remove(organizationId: string, id: string) {
    const employee = await this.prisma.employee.findFirst({ where: { id, organizationId } });
    if (!employee) {
      throw new NotFoundException('Employee not found.');
    }
    return this.prisma.employee.delete({ where: { id } });
  }

  async addActivity(organizationId: string, employeeId: string, dto: CreateEmployeeActivityDto) {
    const employee = await this.prisma.employee.findFirst({ where: { id: employeeId, organizationId } });
    if (!employee) {
      throw new NotFoundException('Employee not found.');
    }
    return this.prisma.employeeActivity.create({ data: { employeeId, note: dto.note } });
  }

  // ---- Bulk import (CSV) — same two-step parse-then-commit shape as
  // MembersService, minus the "assign in batches" step: Role and
  // BranchId are plain values a spreadsheet cell can hold directly, so
  // there's nothing here that needs a post-parse assignment screen.
  // Photo and createLogin are deliberately excluded from bulk import —
  // a photo can't come from a CSV cell, and auto-generating a login
  // (and exposing its password in a results file) for a whole batch at
  // once is a security smell; both stay one-by-one actions. ----

  async parseImportCsv(organizationId: string, dto: { branchId: string; csvContent: string }) {
    await this.assertBranchInOrg(organizationId, dto.branchId);

    const parsedRows = rowsToObjects(parseCsv(dto.csvContent));
    if (parsedRows.length === 0) {
      throw new BadRequestException('The CSV file has no data rows.');
    }
    if (parsedRows.length > IMPORT_ROW_CAP) {
      throw new BadRequestException(`This file has ${parsedRows.length} rows — the maximum per import is ${IMPORT_ROW_CAP}. Split it into smaller files.`);
    }

    const phones = parsedRows.map((r) => r['Phone']).filter(Boolean);
    const emails = parsedRows.map((r) => r['Email']).filter(Boolean);
    const existing = await this.prisma.employee.findMany({
      where: {
        organizationId,
        branchId: dto.branchId,
        OR: [...(phones.length ? [{ phone: { in: phones } }] : []), ...(emails.length ? [{ email: { in: emails } }] : [])],
      },
      select: { phone: true, email: true },
    });
    const existingPhones = new Set(existing.map((e) => e.phone));
    const existingEmails = new Set(existing.map((e) => e.email).filter((e): e is string => !!e));
    const seenPhones = new Set<string>();
    const seenEmails = new Set<string>();

    return {
      rows: parsedRows.map((raw, i) => {
        const errors: string[] = [];
        const name = raw['Name'] ?? '';
        const phone = raw['Phone'] ?? '';
        const email = raw['Email'] || undefined;
        // Free-form now — matched against (or added to) the org's job
        // title list in create(), not a fixed set of allowed values.
        const role = raw['Role']?.trim() || undefined;
        const joinDate = raw['JoinDate'] || undefined;
        const dateOfBirth = raw['DateOfBirth'] || undefined;
        const basicPay = raw['BasicPay'] || undefined;

        if (name.trim().length < 2) errors.push('Name is required (at least 2 characters).');
        if (phone.trim().length < 5) errors.push('Phone is required (at least 5 characters).');
        if (email && !EMAIL_RE.test(email)) errors.push('Email is not a valid address.');
        if (!joinDate || !DATE_RE.test(joinDate)) errors.push('JoinDate is required, in YYYY-MM-DD format.');
        if (dateOfBirth && !DATE_RE.test(dateOfBirth)) errors.push('DateOfBirth must be in YYYY-MM-DD format.');
        if (role && role.length > 60) errors.push('Role must be 60 characters or fewer.');
        if (basicPay && isNaN(Number(basicPay))) errors.push('BasicPay must be a number.');

        if (phone) {
          if (existingPhones.has(phone)) errors.push('Phone already belongs to an existing employee in this branch.');
          else if (seenPhones.has(phone)) errors.push('Phone is duplicated elsewhere in this file.');
          seenPhones.add(phone);
        }
        if (email) {
          if (existingEmails.has(email)) errors.push('Email already belongs to an existing employee in this branch.');
          else if (seenEmails.has(email)) errors.push('Email is duplicated elsewhere in this file.');
          seenEmails.add(email);
        }

        return {
          rowNumber: i + 2,
          data: { name, phone, email, role, joinDate, dateOfBirth, basicPay },
          errors,
        };
      }),
    };
  }

  async bulkCreate(organizationId: string, rows: CreateEmployeeDto[]) {
    if (rows.length > IMPORT_ROW_CAP) {
      throw new BadRequestException(`This request has ${rows.length} rows — the maximum per import is ${IMPORT_ROW_CAP}.`);
    }

    const results: { rowNumber: number; success: boolean; employeeId?: string; error?: string }[] = [];
    for (let i = 0; i < rows.length; i++) {
      try {
        // Bulk-imported rows never create a login, regardless of what's
        // in the DTO — see the class doc comment above.
        const { employee } = await this.create(organizationId, { ...rows[i], createLogin: false });
        results.push({ rowNumber: i + 2, success: true, employeeId: employee.id });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to create this employee.';
        results.push({ rowNumber: i + 2, success: false, error: message });
      }
    }
    return { results };
  }
}
