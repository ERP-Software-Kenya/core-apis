import { Inject } from '@nestjs/common';
import { ICommandHandler } from '@nestjs/cqrs';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import {
  CommandHandlerStrict,
  LocationAccessDeniedException,
  LocationNotFoundException,
} from '../../../../../common';
import { LOCATION_REPO, ORG_MEMBER_REPO, ROLE_REPO, USER_REPO, USER_ROLE_REPO } from '../../../../constants';
import { ILocationRepo } from '../../../locations';
import { IRoleRepo } from '../../../roles';
import { IUserRepo } from '../../../users';
import { IOrgMemberRepo } from '../../../auth/i-org-member.repo';
import { UserRole } from '../../domain';
import { IUserRoleRepo } from '../..';
import { assertRoleGrant } from '../../assert-role-grant';
import { CreateUserRoleCommand } from './create-user-role.command';

@CommandHandlerStrict(CreateUserRoleCommand)
export class CreateUserRoleCommandHandler implements ICommandHandler<CreateUserRoleCommand, UserRole> {
  constructor(
    @Inject(USER_ROLE_REPO) private readonly repo: IUserRoleRepo,
    @Inject(USER_REPO) private readonly userRepo: IUserRepo,
    @Inject(ROLE_REPO) private readonly roleRepo: IRoleRepo,
    @Inject(LOCATION_REPO) private readonly locationRepo: ILocationRepo,
    @Inject(ORG_MEMBER_REPO) private readonly orgMemberRepo: IOrgMemberRepo,
    @InjectPinoLogger(CreateUserRoleCommandHandler.name) private readonly logger: PinoLogger,
  ) {}

  public async execute(command: CreateUserRoleCommand): Promise<UserRole> {
    this.logger.info(`Executing ${CreateUserRoleCommand.name}`);

    await assertRoleGrant(this.userRepo, this.roleRepo, this.orgMemberRepo, {
      userId: command.userId,
      roleId: command.roleId,
      organizationId: command.organizationId,
      callerIsSuperAdmin: command.callerIsSuperAdmin,
    });

    if (command.locationId) {
      await this.assertLocationBelongsToOrg(command.organizationId, command.locationId);
    }

    const userRole = new UserRole();
    userRole.userId = command.userId;
    userRole.roleId = command.roleId;
    userRole.locationId = command.locationId;
    return this.repo.createAsync(userRole);
  }

  private async assertLocationBelongsToOrg(organizationId: string, locationId: string): Promise<void> {
    const location = await this.locationRepo.getAsync(locationId);
    if (!location) throw new LocationNotFoundException(locationId);
    if (location.organizationId !== organizationId) {
      throw new LocationAccessDeniedException(undefined, 'Location does not belong to the same organization.');
    }
  }
}
