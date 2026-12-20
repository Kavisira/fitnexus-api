import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';

/**
 * Email delivery via Brevo's (formerly Sendinblue) SMTP relay, using
 * nodemailer as the SMTP client — Brevo's relay needs real SMTP auth
 * (an SMTP login + SMTP key), unlike Resend's plain HTTP API this
 * replaces, so a proper SMTP transport is required here rather than a
 * simple fetch() call.
 *
 * Same fail-soft contract as WhatsappService/the old Resend client: an
 * email delivery failure never blocks the underlying action (issuing
 * an OTP, raising a notification) — it's only logged, and this
 * service's public methods (sendOtp/sendNotification) never throw.
 *
 * Required env vars (see .env.example):
 *   BREVO_SMTP_LOGIN   — the SMTP login shown alongside the SMTP key
 *                        on Brevo's SMTP & API settings page (NOT the
 *                        key itself — Brevo requires both to
 *                        authenticate).
 *   BREVO_SMTP_KEY     — the SMTP key (used as the SMTP password).
 *   EMAIL_FROM_ADDRESS — a sender verified in Brevo (Senders, Domains
 *                        & Dedicated IPs > Senders) — sends silently
 *                        fail/bounce from Brevo's side if this isn't
 *                        a verified sender, same as any SMTP relay.
 * Optional:
 *   BREVO_SMTP_HOST (default smtp-relay.brevo.com)
 *   BREVO_SMTP_PORT (default 587, STARTTLS — use 465 for implicit TLS)
 *   EMAIL_FROM_NAME (default "FitNexus")
 */
@Injectable()
export class EmailService implements OnModuleDestroy {
  private readonly logger = new Logger(EmailService.name);
  private transporter: Transporter | null = null;
  private readonly fromAddress: string | undefined;
  private readonly fromName: string;

  constructor(private config: ConfigService) {
    const login = this.config.get<string>('BREVO_SMTP_LOGIN')?.trim() || undefined;
    const key = this.config.get<string>('BREVO_SMTP_KEY')?.trim() || undefined;
    const host = this.config.get<string>('BREVO_SMTP_HOST')?.trim() || 'smtp-relay.brevo.com';
    const port = Number(this.config.get<string>('BREVO_SMTP_PORT')?.trim() || '587');
    this.fromAddress = this.config.get<string>('EMAIL_FROM_ADDRESS')?.trim() || undefined;
    this.fromName = this.config.get<string>('EMAIL_FROM_NAME')?.trim() || 'FitNexus';

    if (!login || !key || !this.fromAddress) {
      this.logger.warn(
        'BREVO_SMTP_LOGIN, BREVO_SMTP_KEY and/or EMAIL_FROM_ADDRESS is not set — email sends will be skipped (logged only).',
      );
      return;
    }

    this.transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465, // 465 = implicit TLS, 587/others = STARTTLS
      auth: { user: login, pass: key },
    });
  }

  async onModuleDestroy(): Promise<void> {
    this.transporter?.close();
  }

  // Public site the banners link to, and where each banner image is
  // hosted (served as static assets from the frontend's public/
  // folder — see fit-nexus/public/assets/email/*.jpg — since Brevo/
  // any mail client needs a real public URL, not a relative path or
  // an inline attachment, to render an <img>). Three scenario-specific
  // banners (not one generic one) per the actual brand assets:
  //   payment  — subscription payment succeeded
  //   renewal  — anything expiry/renewal-flavored: subscription
  //              locked, trial ending soon, AND payment failed (a
  //              failed charge is still fundamentally "renew to keep
  //              access", same call to action as the other two)
  //   welcome  — sent once, right after signup verification
  private static readonly SITE_URL = 'https://myfitnexusapp.com';
  // Hosted in the fitnexus Supabase Storage bucket (banners/ folder,
  // public) rather than the frontend's own static assets — avoids
  // depending on a frontend deploy for an email asset to resolve, and
  // Supabase Storage URLs are stable/public once the bucket itself is
  // public.
  private static readonly BANNERS = {
    payment: 'https://cyqyoauwehtddgtdfvlg.supabase.co/storage/v1/object/public/fitnexus/banners/FitNexus%20Payment%20Success%20Banner-2.png',
    renewal: 'https://cyqyoauwehtddgtdfvlg.supabase.co/storage/v1/object/public/fitnexus/banners/FitNexus%20Membership%20Renewal%20Banner-3.png',
    welcome: 'https://cyqyoauwehtddgtdfvlg.supabase.co/storage/v1/object/public/fitnexus/banners/Welcome%20to%20the%20FitNexus%20Gym-1.png',
  } as const;

  /** Wraps a billing/subscription email body with one of the three
   * scenario banners above (clickable — opens the main site) plus a
   * CTA button, so these emails read as a real product communication
   * rather than plain text. Scoped to billing-flavored mail only
   * (payment success/failed, subscription locked, trial ending,
   * welcome) — the OTP email and any future generic notification type
   * stay as plain text on purpose, see the comments on
   * sendOtp/sendNotification below. */
  private wrapBilling(bodyHtml: string, banner: keyof typeof EmailService.BANNERS, ctaLabel = 'Open FitNexus'): string {
    const bannerUrl = EmailService.BANNERS[banner];
    return `
      <div style="font-family: Arial, Helvetica, sans-serif; max-width: 600px; margin: 0 auto; background: #ffffff; border: 1px solid #e5e7eb; border-radius: 12px; overflow: hidden;">
        <a href="${EmailService.SITE_URL}" target="_blank" rel="noopener" style="display: block; line-height: 0;">
          <img src="${bannerUrl}" alt="FitNexus" width="600" style="width: 100%; max-width: 600px; height: auto; display: block; border: 0;" />
        </a>
        <div style="padding: 28px 24px 8px; color: #111827; font-size: 15px; line-height: 1.6;">
          ${bodyHtml}
        </div>
        <div style="padding: 8px 24px 28px;">
          <a href="${EmailService.SITE_URL}" target="_blank" rel="noopener"
             style="display: inline-block; background: #f97316; color: #ffffff; font-weight: bold; font-size: 14px; text-decoration: none; padding: 12px 24px; border-radius: 8px;">
            ${ctaLabel}
          </a>
        </div>
        <div style="padding: 16px 24px; color: #9ca3af; font-size: 12px; border-top: 1px solid #f3f4f6; background: #fafafa;">
          FitNexus — Manage. Analyze. Grow. ·
          <a href="${EmailService.SITE_URL}" target="_blank" rel="noopener" style="color: #f97316; text-decoration: none;">myfitnexusapp.com</a>
        </div>
      </div>`;
  }

  async send(
    to: string,
    subject: string,
    html: string,
    attachments?: { filename: string; content: Buffer; contentType?: string }[],
  ): Promise<void> {
    if (!this.transporter || !this.fromAddress) {
      this.logger.log(`[Email skipped — not configured] would send "${subject}" to ${to}`);
      return;
    }

    try {
      const info = await this.transporter.sendMail({
        from: `"${this.fromName}" <${this.fromAddress}>`,
        to,
        subject,
        html,
        attachments,
      });
      this.logger.log(`Email sent to ${to} ("${subject}"): ${info.messageId}`);
    } catch (err) {
      this.logger.error(`Email send failed for ${to}: ${(err as Error).message}`);
    }
  }

  /** OTP delivery for the EMAIL channel (see OtpService.issue). */
  async sendOtp(email: string, code: string): Promise<void> {
    await this.send(
      email,
      'Your FitNexus verification code',
      `<p>Your FitNexus verification code is <strong>${code}</strong>. It expires in 10 minutes.</p>
       <p>Do not share this code with anyone.</p>`,
    );
  }

  /** Generic notification delivery — used by NotificationsService.notify()
   * when a config's emailEnabled is on and a recipient email is given
   * (lead assignment/overdue to the assigned employee, birthday wishes,
   * membership expiry reminders — see notifications-cron.service.ts). */
  async sendNotification(email: string, title: string, message: string): Promise<void> {
    await this.send(email, title, `<p>${message}</p>`);
  }

  // ---- Platform billing emails (BillingService) ----
  //
  // These three are deliberately NOT routed through the configurable
  // NotificationType/NotificationConfig system every other email here
  // goes through — a subscription receipt or a failed-charge alert is
  // a financial record the Owner needs regardless of their
  // notification preferences, the same reasoning that already makes a
  // member's payment invoice (MembersService.sendPaymentInvoiceMessage)
  // go out unconditionally rather than behind an opt-in toggle. Each
  // one names the organization prominently in the subject/body (the
  // "send from that organization" ask) since the technical From
  // address always stays the one Brevo-verified FitNexus sender —
  // Brevo doesn't let an arbitrary unverified address send mail, so
  // every gym's branding here has to live in the content, not the
  // envelope, exactly like the WhatsApp templates already do.

  /** A subscription charge (new activation or a later renewal)
   * succeeded — confirms the amount/tier/validity. No PDF invoice
   * attached (unlike the member-facing payment_invoice_pdf WhatsApp
   * flow) — the full payment/invoice history is already viewable
   * in-app under Billing; this email is the notification, not the
   * document. */
  async sendSubscriptionPaymentSuccess(
    email: string,
    orgName: string,
    tierLabel: string,
    billingCycleLabel: string,
    amountInr: number | null,
    validUntil: Date,
    // Optional — when BillingService has one ready (see
    // BillingInvoicePdfService), the email carries a real downloadable
    // invoice attachment instead of just the summary text below.
    invoicePdf?: { filename: string; buffer: Buffer },
  ): Promise<void> {
    const amountLine = amountInr != null
      ? `<p>Amount charged: <strong>₹${amountInr.toLocaleString('en-IN')}</strong> (${billingCycleLabel})</p>`
      : '';
    await this.send(
      email,
      `Payment received — ${orgName}'s FitNexus subscription`,
      this.wrapBilling(`<p>Hi,</p>
       <p>We've received your subscription payment for <strong>${orgName}</strong>.</p>
       <p>Plan: <strong>${tierLabel}</strong></p>
       ${amountLine}
       <p>Your subscription is valid until <strong>${validUntil.toDateString()}</strong>.</p>
       <p>Your invoice is attached to this email. You can also view the full payment history any time from Billing inside the app.</p>`, 'payment', 'View billing'),
      invoicePdf ? [{ filename: invoicePdf.filename, content: invoicePdf.buffer, contentType: 'application/pdf' }] : undefined,
    );
  }

  /** A subscription charge/mandate attempt failed — prompts the owner
   * to fix their payment method before the org risks lockout. */
  async sendSubscriptionPaymentFailed(email: string, orgName: string, reason: string): Promise<void> {
    await this.send(
      email,
      `Action needed — payment failed for ${orgName}'s FitNexus subscription`,
      this.wrapBilling(`<p>Hi,</p>
       <p>We were unable to process a subscription payment for <strong>${orgName}</strong>.</p>
       <p>Reason: ${reason}</p>
       <p>Please update your payment method from Billing inside the app to avoid losing access.</p>`, 'renewal', 'Update payment method'),
    );
  }

  /** Same billing-flavored banner treatment as the two methods above,
   * for the two other subscription-related notification types that
   * go through NotificationsService.notify() instead of being called
   * directly from BillingService — SUBSCRIPTION_LOCKED and
   * TRIAL_ENDING (see notify()'s branch in notifications.service.ts).
   * Deliberately separate from the plain-text sendNotification() below
   * so a future, non-billing NotificationType that turns its email
   * channel on does NOT automatically inherit this banner. */
  async sendBillingAlert(email: string, title: string, message: string): Promise<void> {
    await this.send(email, title, this.wrapBilling(`<p>${message}</p>`, 'renewal', 'Renew now'));
  }

  /** Sent once, right after signup verification (both email + phone
   * OTP confirmed and the 30-day trial actually starts — see
   * AuthService.verifyRegisterOtp) — a never-verified/abandoned
   * registration never triggers this. */
  async sendWelcomeEmail(email: string, ownerName: string, orgName: string): Promise<void> {
    await this.send(
      email,
      `Welcome to FitNexus, ${orgName}!`,
      this.wrapBilling(`<p>Hi ${ownerName},</p>
       <p>Welcome to FitNexus — your free 30-day trial for <strong>${orgName}</strong> has started.</p>
       <p>From here you can add branches, bring your team on board, and start managing members, attendance, and billing all in one place.</p>`,
        'welcome', 'Get started'),
    );
  }
}
