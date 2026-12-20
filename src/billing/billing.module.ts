import { Module } from '@nestjs/common';
import { BillingController } from './billing.controller';
import { BillingService } from './billing.service';
import { CashfreeService } from './cashfree.service';
import { EmailService } from '../email/email.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { BillingInvoicePdfService } from './billing-invoice-pdf.service';

@Module({
  controllers: [BillingController],
  providers: [BillingService, CashfreeService, EmailService, WhatsappService, BillingInvoicePdfService],
  exports: [BillingService],
})
export class BillingModule {}
