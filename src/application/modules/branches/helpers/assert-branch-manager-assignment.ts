import { BadRequestException } from '@nestjs/common';
import { ERole } from '../../../../infrastructure/persistence/entities/role.entity';
import { IOrgMemberRepo } from '../../auth/i-org-member.repo';
import { IRoleRepo } from '../../roles';
import { IBranchRepo } from '../i-branch.repo';

export async function assertBranchManagerAssignment(
  userId: string | null | undefined,
  organizationId: string,
  currentBranchId: string | undefined,
  roleRepo: IRoleRepo,
  orgMemberRepo: IOrgMemberRepo,
  branchRepo: IBranchRepo,
): Promise<void> {
  if (!userId) return;

  const membership = await orgMemberRepo.findByUserAndOrgAsync(userId, organizationId);
  if (!membership || membership.status !== 'active') {
    throw new BadRequestException('Branch manager must belong to the same organization.');
  }

  const roles = await roleRepo.allAsync({});
  const branchManagerRole = roles.find((role) => role.name === ERole.BranchManager);
  if (!branchManagerRole || membership.roleId !== branchManagerRole.id) {
    throw new BadRequestException('Selected user must have the Branch Manager role.');
  }

  const existing = await branchRepo.findByManagerIdAsync(userId);
  if (existing && existing.id !== currentBranchId) {
    throw new BadRequestException('Selected user already manages another branch.');
  }
}
