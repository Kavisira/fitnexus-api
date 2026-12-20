import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { AuthService } from './auth.service';
import { RegisterDto } from './dto/register.dto';
import { VerifyRegisterOtpDto } from './dto/verify-register-otp.dto';
import { ResendRegisterOtpDto } from './dto/resend-register-otp.dto';
import { LoginDto } from './dto/login.dto';
import { SelectBranchDto } from './dto/select-branch.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { VerifyResetOtpDto } from './dto/verify-reset-otp.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { CurrentUser, AuthenticatedUser } from './decorators/current-user.decorator';

// Route names match the TODO comments already left in the Angular auth
// components (login.ts, signup.ts, forgot-password.ts) — wire those up
// to these once the frontend has an HTTP client / environment config.
@Controller('auth')
export class AuthController {
  constructor(private authService: AuthService) {}

  @Post('register')
  register(@Body() dto: RegisterDto) {
    return this.authService.register(dto);
  }

  @Post('register/verify-otp')
  verifyRegisterOtp(@Body() dto: VerifyRegisterOtpDto) {
    return this.authService.verifyRegisterOtp(dto);
  }

  @Post('register/resend-otp')
  resendRegisterOtp(@Body() dto: ResendRegisterOtpDto) {
    return this.authService.resendRegisterOtp(dto);
  }

  @Post('login')
  login(@Body() dto: LoginDto) {
    return this.authService.login(dto);
  }

  // Only reached for a login shared across more than one branch's
  // employee record (login() responds with requiresBranchSelection
  // instead of a token in that case) — see AuthService.selectBranch.
  @Post('login/select-branch')
  selectBranch(@Body() dto: SelectBranchDto) {
    return this.authService.selectBranch(dto);
  }

  @Post('forgot-password')
  forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.authService.forgotPassword(dto);
  }

  @Post('forgot-password/resend-otp')
  resendResetOtp(@Body() dto: ForgotPasswordDto) {
    return this.authService.resendResetOtp(dto);
  }

  @Post('forgot-password/verify-otp')
  verifyResetOtp(@Body() dto: VerifyResetOtpDto) {
    return this.authService.verifyResetOtp(dto);
  }

  @Post('forgot-password/reset')
  resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto);
  }

  // No @RequirePermission here — reading your own basic profile is
  // always allowed, unlike Branches/Employees/etc which are gated by
  // the permission matrix. See AuthService.getMe.
  @Get('me')
  @UseGuards(JwtAuthGuard)
  me(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.getMe(user.userId);
  }

  // Silent "keep working" renewal — see session-keepalive.service.ts
  // on the frontend and AuthService.refreshToken's doc comment. Called
  // in the background while the user is actively using the app and
  // their token is getting close to its 30-minute expiry, so an active
  // session never actually hits that wall.
  @Post('refresh')
  @UseGuards(JwtAuthGuard)
  refresh(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.refreshToken(user);
  }

  // Clears this login's currentSessionId so the token being discarded
  // right now can't be reused later and isn't mistaken for a "signed
  // in elsewhere" kickout if this same device logs back in (see
  // AuthService.logout / JwtStrategy.validate).
  @Post('logout')
  @UseGuards(JwtAuthGuard)
  logout(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.logout(user.userId);
  }
}
