import { Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { MEMBER_TOKEN_TYPE } from '../member-auth.constants';
import { MemberContext, MemberSessionService, MemberTokenPayload } from '../member-session.service';
import { sessionEnded } from '../member-access.util';

/** Validates member-app access tokens (`type: "member"`). Staff and
 * platform-admin tokens are rejected here, just as JwtStrategy rejects
 * member tokens — the two kinds never cross over. */
@Injectable()
export class MemberJwtStrategy extends PassportStrategy(Strategy, 'member-jwt') {
  constructor(
    config: ConfigService,
    private sessions: MemberSessionService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.get<string>('JWT_SECRET') ?? 'change-me-in-production',
    });
  }

  async validate(payload: MemberTokenPayload): Promise<MemberContext> {
    if (payload?.type !== MEMBER_TOKEN_TYPE || !payload.sid) {
      throw sessionEnded('SIGNED_OUT');
    }
    return this.sessions.validate(payload);
  }
}
