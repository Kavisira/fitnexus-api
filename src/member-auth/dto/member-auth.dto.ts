import { IsBoolean, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class RequestCodeDto {
  // Any local format: "98400 12345", "+91 98400 12345", "09840012345".
  @IsString()
  @MinLength(10)
  @MaxLength(20)
  phone!: string;

  // WHATSAPP (default) or EMAIL ("Send the code by email instead").
  @IsOptional()
  @IsIn(['WHATSAPP', 'EMAIL'])
  channel?: 'WHATSAPP' | 'EMAIL';
}

export class VerifyCodeDto {
  @IsString()
  @MinLength(10)
  @MaxLength(20)
  phone!: string;

  @Matches(/^\d{6}$/, { message: 'Enter the 6-digit code.' })
  code!: string;

  // "Keep me signed in" — defaults to true.
  @IsOptional()
  @IsBoolean()
  rememberMe?: boolean;

  // True when the request comes from the installed PWA (display-mode:
  // standalone) — only used to label the device.
  @IsOptional()
  @IsBoolean()
  installed?: boolean;
}

export class SelectMembershipDto {
  @IsString()
  selectionToken!: string;

  @IsString()
  memberId!: string;

  @IsOptional()
  @IsBoolean()
  rememberMe?: boolean;

  @IsOptional()
  @IsBoolean()
  installed?: boolean;
}

export class SwitchMembershipDto {
  @IsString()
  memberId!: string;
}

export class RefreshSessionDto {
  @IsString()
  refreshToken!: string;
}

export class HelpRequestDto {
  @IsString()
  @MinLength(10)
  @MaxLength(20)
  phone!: string;
}
