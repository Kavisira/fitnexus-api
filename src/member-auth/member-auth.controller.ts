import { Body, Controller, Delete, Get, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { MemberAuthService } from './member-auth.service';
import { MemberAuthGuard } from './guards/member-auth.guard';
import { CurrentMember } from './decorators/current-member.decorator';
import { MemberContext } from './member-session.service';
import { clientIp } from './member-auth.util';
import {
  HelpRequestDto,
  RefreshSessionDto,
  RequestCodeDto,
  SelectMembershipDto,
  SwitchMembershipDto,
  VerifyCodeDto,
} from './dto/member-auth.dto';

const client = (req: Request) => ({ ip: clientIp(req), userAgent: req.headers['user-agent'] });

/**
 * Member-app sign-in (WhatsApp code) and the signed-in member's own
 * session endpoints. Public routes take no token; the rest need a
 * member token (MemberAuthGuard) — staff tokens are rejected there.
 */
@Controller('member-auth')
export class MemberAuthController {
  constructor(private memberAuth: MemberAuthService) {}

  // ---- Public (not signed in) ----

  @Post('otp/request')
  @HttpCode(200)
  requestCode(@Body() dto: RequestCodeDto, @Req() req: Request) {
    return this.memberAuth.requestCode(dto, client(req));
  }

  @Post('otp/verify')
  @HttpCode(200)
  verifyCode(@Body() dto: VerifyCodeDto, @Req() req: Request) {
    return this.memberAuth.verifyCode(dto, client(req));
  }

  @Post('select-membership')
  @HttpCode(200)
  selectMembership(@Body() dto: SelectMembershipDto, @Req() req: Request) {
    return this.memberAuth.selectMembership(dto, client(req));
  }

  @Post('refresh')
  @HttpCode(200)
  refresh(@Body() dto: RefreshSessionDto) {
    return this.memberAuth.refresh(dto.refreshToken);
  }

  @Post('help-request')
  @HttpCode(200)
  helpRequest(@Body() dto: HelpRequestDto, @Req() req: Request) {
    return this.memberAuth.helpRequest(dto, client(req));
  }

  // ---- Signed-in member ----

  @Get('me')
  @UseGuards(MemberAuthGuard)
  me(@CurrentMember() member: MemberContext) {
    return this.memberAuth.me(member);
  }

  @Get('memberships')
  @UseGuards(MemberAuthGuard)
  memberships(@CurrentMember() member: MemberContext) {
    return this.memberAuth.listMemberships(member);
  }

  @Post('switch-membership')
  @HttpCode(200)
  @UseGuards(MemberAuthGuard)
  switchMembership(@CurrentMember() member: MemberContext, @Body() dto: SwitchMembershipDto, @Req() req: Request) {
    return this.memberAuth.switchMembership(member, dto, client(req));
  }

  @Get('sessions')
  @UseGuards(MemberAuthGuard)
  sessions(@CurrentMember() member: MemberContext) {
    return this.memberAuth.listDevices(member);
  }

  @Post('sessions/sign-out-others')
  @HttpCode(200)
  @UseGuards(MemberAuthGuard)
  signOutOthers(@CurrentMember() member: MemberContext) {
    return this.memberAuth.signOutOtherDevices(member);
  }

  @Delete('sessions/:id')
  @UseGuards(MemberAuthGuard)
  signOutDevice(@CurrentMember() member: MemberContext, @Param('id') id: string) {
    return this.memberAuth.signOutDevice(member, id);
  }

  @Post('logout')
  @HttpCode(200)
  @UseGuards(MemberAuthGuard)
  logout(@CurrentMember() member: MemberContext) {
    return this.memberAuth.logout(member);
  }
}
