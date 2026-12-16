import { IsIn, IsString } from 'class-validator';

export const EMPLOYEE_DOCUMENT_TYPES = ['PAN', 'AADHAR', 'DRIVING_LICENCE', 'VOTER_ID', 'PASSPORT'] as const;
export type EmployeeDocumentTypeValue = (typeof EMPLOYEE_DOCUMENT_TYPES)[number];

export class UploadEmployeeDocumentDto {
  @IsIn(EMPLOYEE_DOCUMENT_TYPES)
  type!: EmployeeDocumentTypeValue;

  @IsString()
  fileDataUrl!: string;

  @IsString()
  fileName!: string;
}
