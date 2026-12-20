import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { Screen } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../auth/guards/permission.guard';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { CurrentUser, AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { MembersService } from './members.service';
import { InvoicePdfService } from './invoice-pdf.service';
import { CreateMemberDto } from './dto/create-member.dto';
import { UpdateMemberDto } from './dto/update-member.dto';
import { CreateMetricEntryDto } from './dto/create-metric-entry.dto';
import { RenewMemberDto } from './dto/renew-member.dto';
import { ParseMembersCsvDto, CommitMembersImportDto } from './dto/import-members.dto';

@Controller('members')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class MembersController {
  constructor(
    private membersService: MembersService,
    private invoicePdfService: InvoicePdfService,
  ) {}

  // branchId passed by the caller is only honored for the owner
  // (chain-wide) — a staff user's own branchId always wins, same pattern
  // as EmployeesController/LeadsController. A TRAINER is additionally
  // scoped to only members assigned to them (assignedTrainerEmployeeId),
  // on top of the branch scope — see findAll/findOne below.

  @Post()
  @RequirePermission(Screen.MEMBERS, 'write')
  create(@CurrentUser() user: AuthenticatedUser, @Body() dto: CreateMemberDto) {
    return this.membersService.create(user.organizationId, dto);
  }

  @Get()
  @RequirePermission(Screen.MEMBERS, 'read')
  findAll(
    @CurrentUser() user: AuthenticatedUser,
    @Query('branchId') branchId?: string,
    @Query('status') status?: string,
    @Query('hasPersonalTrainer') hasPersonalTrainer?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    // branchId/status may now arrive as comma-separated lists from the
    // multi-select filter panel (e.g. "b1,b2"); a single value still works.
    const branchIds = branchId ? branchId.split(',').filter(Boolean) : undefined;
    const statuses = status ? status.split(',').filter(Boolean) : undefined;
    const effectiveBranchIds = user.branchId ? [user.branchId] : branchIds;
    // A Trainer only ever sees members assigned to them as their
    // trainer — enforced here, server-side, same as the branchId
    // override above, never trusted from the query string.
    const assignedTrainerEmployeeId = user.role === 'TRAINER' ? (user.employeeId ?? undefined) : undefined;
    return this.membersService.findAll(user.organizationId, {
      branchIds: effectiveBranchIds,
      statuses,
      hasPersonalTrainer: hasPersonalTrainer === 'true' ? true : hasPersonalTrainer === 'false' ? false : undefined,
      search,
      assignedTrainerEmployeeId,
      page: page ? parseInt(page, 10) : undefined,
      pageSize: pageSize ? parseInt(pageSize, 10) : undefined,
    });
  }

  @Get(':id')
  @RequirePermission(Screen.MEMBERS, 'read')
  findOne(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    const assignedTrainerEmployeeId = user.role === 'TRAINER' ? (user.employeeId ?? undefined) : undefined;
    return this.membersService.findOne(user.organizationId, id, assignedTrainerEmployeeId);
  }

  @Patch(':id')
  @RequirePermission(Screen.MEMBERS, 'write')
  update(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Body() dto: UpdateMemberDto) {
    return this.membersService.update(user.organizationId, id, dto);
  }

  @Delete(':id')
  @RequirePermission(Screen.MEMBERS, 'write')
  remove(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.membersService.remove(user.organizationId, id);
  }

  // Dedicated renewal action — see MembersService.renew's doc comment
  // for why this is separate from the generic Patch edit above.
  @Post(':id/renew')
  @RequirePermission(Screen.MEMBERS, 'write')
  renew(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Body() dto: RenewMemberDto) {
    return this.membersService.renew(user.organizationId, id, dto);
  }

  // Monthly weight/measurement check-ins — feeds the BMI history and
  // the progress-avatar preset on the Members screen.
  @Post(':id/metrics')
  @RequirePermission(Screen.MEMBERS, 'write')
  addMetricEntry(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Body() dto: CreateMetricEntryDto) {
    return this.membersService.addMetricEntry(user.organizationId, id, dto);
  }

  @Get(':id/metrics')
  @RequirePermission(Screen.MEMBERS, 'read')
  listMetricEntries(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.membersService.listMetricEntries(user.organizationId, id);
  }

  // Downloadable PDF invoice — built from the same MemberPayment
  // ledger the WhatsApp invoice text uses, so the two never disagree.
  // 400s (via getInvoiceData) if no payment has been recorded yet
  // (trial members, or a member created but not yet paid).
  @Get(':id/invoice/pdf')
  @RequirePermission(Screen.MEMBERS, 'read')
  async invoicePdf(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Res() res: Response) {
    const { member, payments } = await this.membersService.getInvoiceData(user.organizationId, id);
    const organization = await this.membersService.organizationForPdf(user.organizationId);
    const buffer = await this.invoicePdfService.render(member, payments, organization);
    const filename = `Invoice-${member.name.replace(/[^a-zA-Z0-9]+/g, '-')}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  }

  // Manual-only WhatsApp invoice send. The ONLY place the invoice is
  // ever sent now — create()/update()/renew() no longer auto-send it.
  // Member-only recipient (never the gym owner).
  @Post(':id/invoice/send')
  @RequirePermission(Screen.MEMBERS, 'write')
  sendInvoice(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.membersService.sendInvoiceWhatsapp(user.organizationId, id);
  }

  // ---- Bulk import (CSV) — see MembersService's doc comment on the
  // two-step parse-then-commit design. ----

  @Post('import/parse')
  @RequirePermission(Screen.MEMBERS, 'write')
  parseImportCsv(@CurrentUser() user: AuthenticatedUser, @Body() dto: ParseMembersCsvDto) {
    return this.membersService.parseImportCsv(user.organizationId, dto);
  }

  @Post('import/commit')
  @RequirePermission(Screen.MEMBERS, 'write')
  commitImport(@CurrentUser() user: AuthenticatedUser, @Body() dto: CommitMembersImportDto) {
    return this.membersService.bulkCreate(user.organizationId, dto.rows);
  }
}
