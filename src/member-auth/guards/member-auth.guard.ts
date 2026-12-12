import { Injectable } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

/** `@UseGuards(MemberAuthGuard)` on any member-app route. Puts a
 * MemberContext on request.user — read it with `@CurrentMember()`.
 * Member routes must take the member id from there, never from the URL. */
@Injectable()
export class MemberAuthGuard extends AuthGuard('member-jwt') {}
