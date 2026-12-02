import { IsIn, IsNumberString, IsOptional, IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';

export const SALARY_COMPONENT_TYPES = ['EARNING', 'DEDUCTION'] as const;
export const SALARY_COMPONENT_MODES = ['PERCENT', 'FLAT'] as const;

/** One line of an employee's salary structure, as sent from the
 * Employees form's editable component list (see employees.ts). Either
 * a percentage of basicPay (mode PERCENT, the original/default) or a
 * flat rupee amount independent of basicPay (mode FLAT) — see the
 * SalaryComponent model comment. */
export class SalaryComponentDto {
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  name!: string;

  @IsIn(SALARY_COMPONENT_TYPES)
  type!: (typeof SALARY_COMPONENT_TYPES)[number];

  @IsOptional()
  @IsIn(SALARY_COMPONENT_MODES)
  mode?: (typeof SALARY_COMPONENT_MODES)[number];

  // Plain numeric string (e.g. "12.5") — Prisma stores it as Decimal;
  // the service converts. Range is enforced in the service (0-100)
  // since class-validator's numeric decorators don't check bounds.
  // Required when mode is PERCENT (or omitted, since PERCENT is the
  // default) — ignored when mode is FLAT.
  @ValidateIf((o) => (o.mode ?? 'PERCENT') === 'PERCENT')
  @IsNumberString()
  percent?: string;

  // Plain numeric string, a fixed rupee amount. Required when mode is
  // FLAT — ignored when mode is PERCENT.
  @ValidateIf((o) => o.mode === 'FLAT')
  @IsNumberString()
  amount?: string;
}
