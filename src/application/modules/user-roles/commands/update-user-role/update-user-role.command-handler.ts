import { Inject } from '@nestjs/common';
import { ICommandHandler } from '@nestjs/cqrs';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import {
  CommandHandlerStrict,
  LocationAccessDeniedException,
  LocationNotFoundException,
  UserRoleNotFoundException,
} from '../../../../../common';
import { LOCATION_REPO, ORG_MEMBER_REPO, ROLE_REPO, USER_REPO, USER_ROLE_REPO } from '../../../../constants';
import { ILocationRepo } from '../../../locations';
import { IRoleRepo } from '../../../roles';
import { IUserRepo } from '../../../users';
import { IOrgMemberRepo } from '../../../auth/i-org-member.repo';
import { UserRole } from '../../domain';
import { IUserRoleRepo } from '../..';
import { assertRoleGrant } from '../../assert-role-grant';
import { UpdateUserRoleCommand } from './update-user-role.command';

@CommandHandlerStrict(UpdateUserRoleCommand)
export class UpdateUserRoleCommandHandler implements ICommandHandler<UpdateUserRoleCommand, UserRole> {
  constructor(
    @Inject(USER_ROLE_REPO) private readonly repo: IUserRoleRepo,
    @Inject(USER_REPO) private readonly userRepo: IUserRepo,
    @Inject(ROLE_REPO) private readonly roleRepo: IRoleRepo,
    @Inject(LOCATION_REPO) private readonly locationRepo: ILocationRepo,
    @Inject(ORG_MEMBER_REPO) private readonly orgMemberRepo: IOrgMemberRepo,
    @InjectPinoLogger(UpdateUserRoleCommandHandler.name) private readonly logger: PinoLogger,
  ) {}

  public async execute(command: UpdateUserRoleCommand): Promise<UserRole> {
    this.logger.info(`Executing ${UpdateUserRoleCommand.name}`);

    const existing = await this.repo.getAsync(command.id);
    if (!existing) throw new UserRoleNotFoundException(command.id);

    const roleId = command.roleId ?? existing.roleId;
    await assertRoleGrant(this.userRepo, this.roleRepo, this.orgMemberRepo, {
      userId: existing.userId,
      roleId,
      organizationId: command.organizationId,
      callerIsSuperAdmin: command.callerIsSuperAdmin,
    });

    if (command.locationId) {
      await this.assertLocationBelongsToOrg(command.organizationId, command.locationId);
    }

    const updated = new UserRole();
    updated.id = existing.id;
    updated.userId = existing.userId;
    updated.roleId = roleId;
    updated.locationId = command.locationId;
    return this.repo.updateAsync(updated);
  }

  private async assertLocationBelongsToOrg(organizationId: string, locationId: string): Promise<void> {
    const location = await this.locationRepo.getAsync(locationId);
    if (!location) throw new LocationNotFoundException(locationId);
    if (location.organizationId !== organizationId) {
      throw new LocationAccessDeniedException(undefined, 'Location does not belong to the same organization.');
    }
  }
}
