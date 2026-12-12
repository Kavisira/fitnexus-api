import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { MemberThrottleService, phoneThrottleKey } from './member-throttle.service';
import { MemberSessionService } from './member-session.service';

export type AppAccessStatus = 'NOT_SIGNED_IN' | 'ACTIVE' | 'LOCKED' | 'TURNED_OFF';

/**
 * The member card's "App access" tab (staff side). Members never get a
 * password, so there is nothing to create here — only invite, unlock,
 * sign out and turn access off or on.
 */
@Injectable()
export class MemberAppAccessService {
  constructor(
    private prisma: PrismaService,
    private whatsapp: WhatsappService,
    private throttle: MemberThrottleService,
    private sessions: MemberSessionService,
    private config: ConfigService,
  ) {}

  /** Same tenant + branch scoping as the rest of /members: staff with a
   * branch only see that branch's members. */
  private async findMember(user: AuthenticatedUser, memberId: string) {
    const member = await this.prisma.member.findFirst({
      where: {
        id: memberId,
        organizationId: user.organizationId,
        ...(user.branchId ? { branchId: user.branchId } : {}),
      },
      select: {
        id: true,
        name: true,
        phone: true,
        phoneKey: true,
        appAccessDisabled: true,
        appInvitedAt: true,
        organization: { select: { name: true, memberAppEnabled: true } },
      },
    });
    if (!member) {
      throw new NotFoundException('Member not found.');
    }
    return member;
  }

  async status(user: AuthenticatedUser, memberId: string) {
    const member = await this.findMember(user, memberId);
    const [lockedUntil, activeDevices, lastSession] = await Promise.all([
      member.phoneKey ? this.throttle.lockedUntil(phoneThrottleKey(member.phoneKey)) : Promise.resolve(null),
      this.prisma.memberSession.count({ where: { memberId, revokedAt: null, expiresAt: { gt: new Date() } } }),
      this.prisma.memberSession.findFirst({ where: { memberId }, orderBy: { lastUsedAt: 'desc' }, select: { lastUsedAt: true, deviceLabel: true } }),
    ]);

    let status: AppAccessStatus = 'NOT_SIGNED_IN';
    if (member.appAccessDisabled) status = 'TURNED_OFF';
    else if (lockedUntil) status = 'LOCKED';
    else if (lastSession) status = 'ACTIVE';

    return {
      status,
      gymAppEnabled: member.organization.memberAppEnabled,
      signsInWith: member.phone,
      lockedUntil,
      activeDevices,
      lastSignInAt: lastSession?.lastUsedAt ?? null,
      lastDevice: lastSession?.deviceLabel ?? null,
      invitedAt: member.appInvitedAt,
    };
  }

  /** Sends the WhatsApp app invite (needs the member_app_invite template). */
  async invite(user: AuthenticatedUser, memberId: string) {
    const member = await this.findMember(user, memberId);
    if (!member.organization.memberAppEnabled) {
      throw new BadRequestException('Turn on the member app in Organization settings first.');
    }
    if (member.appAccessDisabled) {
      throw new BadRequestException("This member's app access is turned off. Turn it on before sending an invite.");
    }
    if (!member.phoneKey) {
      throw new BadRequestException('Add a mobile number to this member first.');
    }
    const frontend = this.config.get<string>('FRONTEND_PUBLIC_URL');
    const appUrl = this.config.get<string>('MEMBER_APP_URL') ?? (frontend ? `${frontend}/m/login` : null);
    if (!appUrl) {
      throw new BadRequestException('The member app link is not configured (FRONTEND_PUBLIC_URL).');
    }
    await this.whatsapp.sendMemberAppInvite(member.phone, member.name, member.organization.name, appUrl);
    await this.prisma.member.update({ where: { id: member.id }, data: { appInvitedAt: new Date() } });
    return this.status(user, memberId);
  }

  async unlock(user: AuthenticatedUser, memberId: string) {
    const member = await this.findMember(user, memberId);
    if (member.phoneKey) {
      await this.throttle.unlock(phoneThrottleKey(member.phoneKey));
    }
    return this.status(user, memberId);
  }

  async signOutAll(user: AuthenticatedUser, memberId: string) {
    await this.findMember(user, memberId);
    await this.sessions.revokeAllForMember(memberId, 'SIGNED_OUT_BY_GYM');
    return this.status(user, memberId);
  }

  async setDisabled(user: AuthenticatedUser, memberId: string, disabled: boolean) {
    await this.findMember(user, memberId);
    await this.prisma.member.update({ where: { id: memberId }, data: { appAccessDisabled: disabled } });
    if (disabled) {
      await this.sessions.revokeAllForMember(memberId, 'ACCESS_DISABLED');
    }
    return this.status(user, memberId);
  }
}
