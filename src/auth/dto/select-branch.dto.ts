import { IsString } from 'class-validator';

/** Step 2 of login, only used when login() responds with
 * `requiresBranchSelection: true` (a login whose phone/password is
 * shared across more than one Employee record — see
 * Employee.loginUserId's doc comment). `selectionToken` is the
 * short-lived token that response carried; `employeeId` is whichever
 * option the person picked from that response's `options` list. */
export class SelectBranchDto {
  @IsString()
  selectionToken!: string;

  @IsString()
  employeeId!: string;
}
