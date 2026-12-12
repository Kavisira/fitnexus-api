import { Controller, Get, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { Screen } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../auth/guards/permission.guard';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { CurrentUser, AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { MemberAppAccessService } from './member-app-access.service';

/** Staff-only: the member card's "App access" tab. Governed by the
 * MEMBERS permission, like the rest of the member card. */
@Controller('members/:memberId/app-access')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class MemberAppAccessController {
  constructor(private appAccess: MemberAppAccessService) {}

  @Get()
  @RequirePermission(Screen.MEMBERS, 'read')
  status(@CurrentUser() user: AuthenticatedUser, @Param('memberId') memberId: string) {
    return this.appAccess.status(user, memberId);
  }

  @Post('invite')
  @HttpCode(200)
  @RequirePermission(Screen.MEMBERS, 'write')
  invite(@CurrentUser() user: AuthenticatedUser, @Param('memberId') memberId: string) {
    return this.appAccess.invite(user, memberId);
  }

  @Post('unlock')
  @HttpCode(200)
  @RequirePermission(Screen.MEMBERS, 'write')
  unlock(@CurrentUser() user: AuthenticatedUser, @Param('memberId') memberId: string) {
    return this.appAccess.unlock(user, memberId);
  }

  @Post('sign-out')
  @HttpCode(200)
  @RequirePermission(Screen.MEMBERS, 'write')
  signOut(@CurrentUser() user: AuthenticatedUser, @Param('memberId') memberId: string) {
    return this.appAccess.signOutAll(user, memberId);
  }

  @Post('disable')
  @HttpCode(200)
  @RequirePermission(Screen.MEMBERS, 'write')
  disable(@CurrentUser() user: AuthenticatedUser, @Param('memberId') memberId: string) {
    return this.appAccess.setDisabled(user, memberId, true);
  }

  @Post('enable')
  @HttpCode(200)
  @RequirePermission(Screen.MEMBERS, 'write')
  enable(@CurrentUser() user: AuthenticatedUser, @Param('memberId') memberId: string) {
    return this.appAccess.setDisabled(user, memberId, false);
  }
}
