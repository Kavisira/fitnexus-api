import { ExecutionContext, createParamDecorator } from '@nestjs/common';
import { MemberContext } from '../member-session.service';

/** Use inside a route guarded by MemberAuthGuard: `@CurrentMember() member: MemberContext`. */
export const CurrentMember = createParamDecorator((_data: unknown, ctx: ExecutionContext): MemberContext => {
  return ctx.switchToHttp().getRequest().user;
});
