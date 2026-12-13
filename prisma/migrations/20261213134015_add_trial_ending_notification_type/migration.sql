-- Add TRIAL_ENDING to the NotificationType enum (see NotificationsCronService.checkTrialEndingReminder).
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'TRIAL_ENDING';
