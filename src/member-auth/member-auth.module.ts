import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { AuthModule } from '../auth/auth.module';
import { RolesModule } from '../roles/roles.module';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { EmailModule } from '../email/email.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { MemberAuthController } from './member-auth.controller';
import { MemberAppAccessController } from './member-app-access.controller';
import { MemberAuthService } from './member-auth.service';
import { MemberAppAccessService } from './member-app-access.service';
import { MemberSessionService } from './member-session.service';
import { MemberThrottleService } from './member-throttle.service';
import { MemberJwtStrategy } from './strategies/member-jwt.strategy';
import { MemberAuthGuard } from './guards/member-auth.guard';

/**
 * Member app sign-in (mobile number + WhatsApp code) and sessions, plus
 * the staff "App access" endpoints. Member tokens carry type "member"
 * and only pass MemberAuthGuard; staff JwtStrategy rejects them.
 * Exports MemberAuthGuard + MemberSessionService for the member-facing
 * data modules (Phase 3).
 */
@Module({
  imports: [
    PassportModule,
    // AuthModule for PermissionGuard (staff controller); RolesModule
    // for PermissionGuard's own RolesService dependency — same reason
    // NotificationsModule imports both.
    AuthModule,
    RolesModule,
    WhatsappModule,
    EmailModule,
    NotificationsModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('JWT_SECRET') ?? 'change-me-in-production',
      }),
    }),
  ],
  controllers: [MemberAuthController, MemberAppAccessController],
  providers: [MemberAuthService, MemberAppAccessService, MemberSessionService, MemberThrottleService, MemberJwtStrategy, MemberAuthGuard],
  exports: [MemberAuthGuard, MemberSessionService],
})
export class MemberAuthModule {}
