jest.mock('@automapper/classes', () => ({ AutoMap: () => () => undefined }));
jest.mock('../../../../../infrastructure/persistence/entities/role.entity', () => ({
  ERole: { SuperAdmin: 'super_admin', OrgAdmin: 'org_admin', BranchManager: 'branch_manager', Driver: 'driver', Packer: 'packer' },
  RoleEntity: class RoleEntity {},
}));

import { BadRequestException } from '@nestjs/common';
import { assertBranchManagerAssignment } from '../../../../../application/modules/branches/helpers/assert-branch-manager-assignment';

describe('assertBranchManagerAssignment', () => {
  const roleRepo = { allAsync: jest.fn() };
  const orgMemberRepo = { findByUserAndOrgAsync: jest.fn() };
  const branchRepo = { findByManagerIdAsync: jest.fn() };

  beforeEach(() => {
    jest.resetAllMocks();
    orgMemberRepo.findByUserAndOrgAsync.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1', roleId: 'role-1', status: 'active' });
    roleRepo.allAsync.mockResolvedValue([{ id: 'role-1', name: 'branch_manager' }]);
    branchRepo.findByManagerIdAsync.mockResolvedValue(null);
  });

  const run = (currentBranchId?: string) => assertBranchManagerAssignment(
    'user-1', 'org-1', currentBranchId, roleRepo as never,
    orgMemberRepo as never, branchRepo as never,
  );

  it('accepts a same-org user with the branch manager role', async () => {
    await expect(run()).resolves.toBeUndefined();
  });

  it('skips the check when userId is null', async () => {
    await expect(assertBranchManagerAssignment(null, 'org-1', undefined, roleRepo as never, orgMemberRepo as never, branchRepo as never)).resolves.toBeUndefined();
    expect(orgMemberRepo.findByUserAndOrgAsync).not.toHaveBeenCalled();
  });

  it('rejects a user with no active membership in the organization', async () => {
    orgMemberRepo.findByUserAndOrgAsync.mockResolvedValue(null);
    await expect(run()).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a user with removed membership status', async () => {
    orgMemberRepo.findByUserAndOrgAsync.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1', roleId: 'role-1', status: 'removed' });
    await expect(run()).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a user who does not have the branch manager role', async () => {
    orgMemberRepo.findByUserAndOrgAsync.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1', roleId: 'role-other', status: 'active' });
    await expect(run()).rejects.toThrow('Branch Manager role');
  });

  it('rejects a user who already manages another branch', async () => {
    branchRepo.findByManagerIdAsync.mockResolvedValue({ id: 'branch-2' });
    await expect(run('branch-1')).rejects.toThrow('already manages another branch');
  });
});
