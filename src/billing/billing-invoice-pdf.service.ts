import { Injectable } from '@nestjs/common';
import PDFDocument = require('pdfkit');

function formatMoney(value: number): string {
  return value.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/**
 * Renders a simple, plain-text-style invoice PDF for an org's own
 * FitNexus subscription payment — the platform billing itself, not a
 * member's gym-membership invoice (see MembersService's
 * InvoicePdfService for that, separate on purpose: different payer,
 * different currency/tax model entirely, so they don't share a
 * renderer). Deliberately plain (no logo/letterhead, no GST
 * breakdown) — same level of formality as the existing member invoice
 * PDF, not a legal tax invoice. Revisit if FitNexus ever needs GST
 * registration on its own platform fees.
 */
@Injectable()
export class BillingInvoicePdfService {
  async render(params: {
    orgName: string;
    tierLabel: string;
    billingCycleLabel: string;
    amountInr: number | null;
    paidAt: Date;
    validUntil: Date;
  }): Promise<Buffer> {
    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

    doc.fontSize(20).text('FitNexus', { continued: false });
    doc.fontSize(10).fillColor('#666').text('Subscription Payment Invoice').moveDown(1.5);
    doc.fillColor('#000');

    doc.fontSize(11).text(`Billed to: ${params.orgName}`);
    doc.text(`Invoice date: ${params.paidAt.toDateString()}`);
    doc.moveDown(1);

    doc.fontSize(12).text('Summary', { underline: true }).moveDown(0.5);
    doc.fontSize(11);
    doc.text(`Plan: ${params.tierLabel}`);
    doc.text(`Billing cycle: ${params.billingCycleLabel}`);
    doc.text(`Amount paid: ${params.amountInr != null ? `Rs. ${formatMoney(params.amountInr)}` : 'N/A'}`);
    doc.text(`Valid until: ${params.validUntil.toDateString()}`);
    doc.moveDown(1.5);

    doc.fontSize(9).fillColor('#888').text('Paid via Cashfree. This is a system-generated invoice for your FitNexus subscription, not a member-facing invoice.');

    doc.end();
    return done;
  }
}
