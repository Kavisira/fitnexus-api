-- Member app login: WhatsApp-code sign-in for gym members (src/member-auth).

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'MEMBER_APP_HELP';

-- AlterTable
ALTER TABLE "organizations" ADD COLUMN     "memberAppEnabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "members" ADD COLUMN     "appAccessDisabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "appInvitedAt" TIMESTAMP(3),
ADD COLUMN     "memberAccountId" TEXT,
ADD COLUMN     "phoneKey" TEXT;

-- CreateTable
CREATE TABLE "member_accounts" (
    "id" TEXT NOT NULL,
    "phoneKey" TEXT NOT NULL,
    "lastLoginAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "member_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "member_sessions" (
    "id" TEXT NOT NULL,
    "memberAccountId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "refreshTokenHash" TEXT NOT NULL,
    "rememberMe" BOOLEAN NOT NULL DEFAULT true,
    "deviceLabel" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "revokedReason" TEXT,

    CONSTRAINT "member_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "member_otps" (
    "id" TEXT NOT NULL,
    "phoneKey" TEXT NOT NULL,
    "channel" "OtpChannel" NOT NULL,
    "codeHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "member_otps_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "member_auth_throttles" (
    "key" TEXT NOT NULL,
    "windowStart" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "requestCount" INTEGER NOT NULL DEFAULT 0,
    "lastRequestAt" TIMESTAMP(3),
    "failedAttempts" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),
    "helpRequestedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "member_auth_throttles_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE UNIQUE INDEX "member_accounts_phoneKey_key" ON "member_accounts"("phoneKey");

-- CreateIndex
CREATE UNIQUE INDEX "member_sessions_refreshTokenHash_key" ON "member_sessions"("refreshTokenHash");

-- CreateIndex
CREATE INDEX "member_sessions_memberAccountId_idx" ON "member_sessions"("memberAccountId");

-- CreateIndex
CREATE INDEX "member_sessions_memberId_idx" ON "member_sessions"("memberId");

-- CreateIndex
CREATE INDEX "member_otps_phoneKey_createdAt_idx" ON "member_otps"("phoneKey", "createdAt");

-- CreateIndex
CREATE INDEX "members_phoneKey_idx" ON "members"("phoneKey");

-- AddForeignKey
ALTER TABLE "members" ADD CONSTRAINT "members_memberAccountId_fkey" FOREIGN KEY ("memberAccountId") REFERENCES "member_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "member_sessions" ADD CONSTRAINT "member_sessions_memberAccountId_fkey" FOREIGN KEY ("memberAccountId") REFERENCES "member_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "member_sessions" ADD CONSTRAINT "member_sessions_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "members"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill phoneKey for existing members. Must match memberPhoneKey()
-- in src/common/phone.util.ts: digits only, leading zeros stripped,
-- and "91" prepended to a bare 10-digit (Indian) number.
UPDATE "members" m
SET "phoneKey" = CASE
    WHEN length(k.digits) = 0 THEN NULL
    WHEN length(k.digits) = 10 THEN '91' || k.digits
    ELSE k.digits
  END
FROM (
  SELECT id, ltrim(regexp_replace(phone, '\D', '', 'g'), '0') AS digits
  FROM "members"
) k
WHERE m.id = k.id;
