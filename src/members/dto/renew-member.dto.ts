import { IsDateString, IsNumber, IsOptional, IsString, Min } from 'class-validator';

/** A dedicated renewal transaction, distinct from an ordinary profile
 * edit (UpdateMemberDto) — see RENEW doc comment on
 * MembersService.renew for why editing alone was never a clean way to
 * do this. planId/offerId default to the member's current plan/offer
 * (re-buying the same plan) if omitted; startDate defaults to today.
 * paymentMode is a free string, same as Create/UpdateMemberDto — no
 * payment gateway is wired up, it's just a record of how they paid. */
export class RenewMemberDto {
  @IsOptional() @IsString() planId?: string;
  @IsOptional() @IsString() offerId?: string;
  @IsOptional() @IsDateString() startDate?: string;

  // How much of this new period's price is being paid right now —
  // required, since a renewal with no amount specified is ambiguous
  // (unlike create(), which defaults silently to 0). Clamped to
  // [0, totalPayable] in the service, same as every other amountPaid
  // field in this module.
  @IsNumber() @Min(0) amountPaid!: number;

  @IsOptional() @IsString() paymentMode?: string;
}
