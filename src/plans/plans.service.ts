import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreatePlanDto } from './dto/create-plan.dto';
import { UpdatePlanDto } from './dto/update-plan.dto';

const BRANCH_SELECT = { id: true, location: true, currency: true, taxRatePercent: true };

@Injectable()
export class PlansService {
  constructor(private prisma: PrismaService) {}

  /** Confirms a branchId actually belongs to the caller's organization —
   * same pattern as LeadsService.assertBranchInOrg. */
  private async assertBranchInOrg(organizationId: string, branchId: string) {
    const branch = await this.prisma.branch.findFirst({ where: { id: branchId, organizationId } });
    if (!branch) {
      throw new NotFoundException('Branch not found.');
    }
  }

  /** Case-insensitive/whitespace-tolerant duplicate-name check within the
   * branch, same reasoning as BranchesService.assertUniqueLocation — the
   * @@unique([branchId, name]) in the schema is the authoritative guard,
   * this just gives a friendlier message first. */
  private async assertUniqueName(branchId: string, name: string, excludeId?: string) {
    const norm = (v: string) => v.trim().toLowerCase();

    const candidates = await this.prisma.membershipPlan.findMany({
      where: { branchId, ...(excludeId ? { id: { not: excludeId } } : {}) },
      select: { name: true },
    });

    if (candidates.some((p) => norm(p.name) === norm(name))) {
      throw new ConflictException('A plan with this name already exists at this branch.');
    }
  }

  async create(organizationId: string, dto: CreatePlanDto) {
    await this.assertBranchInOrg(organizationId, dto.branchId);
    await this.assertUniqueName(dto.branchId, dto.name);

    return this.prisma.membershipPlan.create({
      data: {
        organizationId,
        branchId: dto.branchId,
        name: dto.name,
        price: dto.price,
        duration: dto.duration,
        startDate: this.parseOptionalDate(dto.startDate, 'Start date') ?? null,
        endDate: this.parseOptionalDate(dto.endDate, 'End date') ?? null,
      },
      include: { branch: { select: BRANCH_SELECT } },
    });
  }

  /** Parses an optional ISO date string (or null to clear) into a Date
   * or null, throwing on anything that doesn't parse. Shared by Plans
   * and would be by Offers too if they lived in the same service. */
  private parseOptionalDate(value: string | null | undefined, field: string): Date | null | undefined {
    if (value === undefined) return undefined;
    if (value === null || value === '') return null;
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) {
      throw new BadRequestException(`${field} is not a valid date.`);
    }
    return d;
  }


  /** ownBranchId narrows the list to a single branch — passed for staff
   * users (Trainer/Manager/Front Desk), who only ever see their own
   * branch's plans; the owner passes undefined/null and sees the whole
   * chain (optionally still filterable via the branchId query param). */
  findAll(organizationId: string, branchId?: string | null, ownBranchId?: string | null) {
    const effectiveBranchId = ownBranchId ?? branchId;
    return this.prisma.membershipPlan.findMany({
      where: { organizationId, ...(effectiveBranchId ? { branchId: effectiveBranchId } : {}) },
      include: { branch: { select: BRANCH_SELECT } },
      orderBy: [{ branchId: 'asc' }, { createdAt: 'asc' }],
    });
  }

  async findOne(organizationId: string, id: string) {
    const plan = await this.prisma.membershipPlan.findFirst({
      where: { id, organizationId },
      include: { branch: { select: BRANCH_SELECT } },
    });
    if (!plan) {
      throw new NotFoundException('Plan not found.');
    }
    return plan;
  }

  async update(organizationId: string, id: string, dto: UpdatePlanDto) {
    const plan = await this.findOne(organizationId, id);

    const targetBranchId = dto.branchId ?? plan.branchId;
    if (dto.branchId && dto.branchId !== plan.branchId) {
      await this.assertBranchInOrg(organizationId, dto.branchId);
    }
    if (dto.name !== undefined && dto.name.trim().toLowerCase() !== plan.name.trim().toLowerCase()) {
      await this.assertUniqueName(targetBranchId, dto.name, id);
    } else if (dto.branchId && dto.branchId !== plan.branchId) {
      // Branch changed but name didn't — still need to check the name
      // doesn't collide with an existing plan at the *new* branch.
      await this.assertUniqueName(targetBranchId, plan.name, id);
    }

    const startDate = this.parseOptionalDate(dto.startDate, 'Start date');
    const endDate = this.parseOptionalDate(dto.endDate, 'End date');

    return this.prisma.membershipPlan.update({
      where: { id },
      data: {
        ...(dto.branchId !== undefined ? { branchId: dto.branchId } : {}),
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.price !== undefined ? { price: dto.price } : {}),
        ...(dto.duration !== undefined ? { duration: dto.duration } : {}),
        ...(startDate !== undefined ? { startDate } : {}),
        ...(endDate !== undefined ? { endDate } : {}),
      },
      include: { branch: { select: BRANCH_SELECT } },
    });
  }

  async remove(organizationId: string, id: string) {
    await this.findOne(organizationId, id);

    // Member.planId is onDelete: SetNull at the DB level, so without
    // this check the delete would silently go through and every
    // active member on this plan would just lose their plan reference
    // with no warning — breaks their renewal flow and anything that
    // displays "which plan is this member on" with no trace of what
    // they were actually on. Block instead; the admin has to move
    // them onto a different plan (edit/renew) first. Only counts
    // ACTIVE members — an INACTIVE member still pointing at this plan
    // isn't actively relying on it day-to-day, so it doesn't block the
    // delete (losing that historical reference is a lesser concern
    // than breaking someone's current membership).
    const activeMemberCount = await this.prisma.member.count({ where: { planId: id, status: 'ACTIVE' } });
    if (activeMemberCount > 0) {
      throw new ConflictException(
        `${activeMemberCount} active member${activeMemberCount === 1 ? ' is' : 's are'} currently on this plan. Move them to a different plan before deleting it.`,
      );
    }

    return this.prisma.membershipPlan.delete({ where: { id } });
  }
}
