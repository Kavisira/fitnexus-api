import { IsBoolean } from 'class-validator';

export class SetMemberAppDto {
  @IsBoolean()
  enabled!: boolean;
}
