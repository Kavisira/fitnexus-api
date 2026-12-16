import { Module } from '@nestjs/common';
import { EmployeesController } from './employees.controller';
import { EmployeesService } from './employees.service';
import { AuthModule } from '../auth/auth.module';
import { RolesModule } from '../roles/roles.module';
import { BillingModule } from '../billing/billing.module';
import { S3Service } from '../uploads/s3.service';

@Module({
  imports: [AuthModule, RolesModule, BillingModule],
  controllers: [EmployeesController],
  providers: [EmployeesService, S3Service],
  exports: [EmployeesService],
})
export class EmployeesModule {}
