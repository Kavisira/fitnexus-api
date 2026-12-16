import { Module } from '@nestjs/common';
import { BillingController } from './billing.controller';
import { BillingService } from './billing.service';
import { CashfreeService } from './cashfree.service';
import { EmailService } from '../email/email.service';

@Module({
  controllers: [BillingController],
  providers: [BillingService, CashfreeService, EmailService],
  exports: [BillingService],
})
export class BillingModule {}
