import { UserNotFoundException, UserRoleNotAllowedException } from '../../../common';
import { ERole } from '../../../infrastructure';
import { IOrgMemberRepo } from '../auth/i-org-member.repo';
import { IRoleRepo } from '../roles';
import { IUserRepo } from '../users';

export async function assertRoleGrant(
  userRepo: IUserRepo,
  roleRepo: IRoleRepo,
  orgMemberRepo: IOrgMemberRepo,
  params: {
    userId: string;
    roleId: string;
    organizationId?: string;
    callerIsSuperAdmin: boolean;
  },
): Promise<void> {
  const targetUser = await userRepo.getAsync(params.userId);
  if (!targetUser) throw new UserNotFoundException(params.userId);

  if (!params.callerIsSuperAdmin && params.organizationId) {
    const membership = await orgMemberRepo.findByUserAndOrgAsync(params.userId, params.organizationId);
    if (!membership || membership.status !== 'active') {
      throw new UserRoleNotAllowedException();
    }
  }

  const role = await roleRepo.getAsync(params.roleId);
  if (!role || (role.name === (ERole.SuperAdmin as string) && !params.callerIsSuperAdmin)) {
    throw new UserRoleNotAllowedException();
  }
}
