import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { InjectRepository } from '@nestjs/typeorm';
import { createClerkClient } from '@clerk/backend';
import { passportJwtSecret } from 'jwks-rsa';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { ExtractJwt, SecretOrKeyProvider, Strategy } from 'passport-jwt';
import { Repository } from 'typeorm';
import { Request } from 'express';
import { ICoreApiConfig } from '../../../configuration';
import { UserEntity, UserRoleEntity, OrgMemberEntity, LocationEntity, BranchEntity } from '../../../infrastructure/persistence/entities';
import { ERole } from '../../../infrastructure/persistence/entities/role.entity';
import { CLERK_STRATEGY, SESSION_INACTIVE_CODE } from '../constants';
import { AuthenticatedUser, ClerkJwtPayload } from '../types';

function inferIssuer(jwksUrl: string): string {
  return jwksUrl.replace(/\/\.well-known\/jwks\.json\/?$/, "").replace(/\/$/, "");
}

@Injectable()
export class ClerkJwtStrategy extends PassportStrategy(Strategy, CLERK_STRATEGY) {
  private readonly clerkClient: ReturnType<typeof createClerkClient>;

  constructor(
    private readonly configService: ConfigService<ICoreApiConfig>,
    @InjectRepository(UserEntity) private readonly userRepo: Repository<UserEntity>,
    @InjectRepository(UserRoleEntity) private readonly userRoleRepo: Repository<UserRoleEntity>,
    @InjectRepository(OrgMemberEntity) private readonly orgMemberRepo: Repository<OrgMemberEntity>,
    @InjectRepository(LocationEntity) private readonly locationRepo: Repository<LocationEntity>,
    @InjectRepository(BranchEntity) private readonly branchRepo: Repository<BranchEntity>,
    @InjectPinoLogger(ClerkJwtStrategy.name) private readonly logger: PinoLogger,
  ) {
    const clerkCfg = configService.get<ICoreApiConfig["clerk"]>("clerk");
    const issuer = clerkCfg.issuer || inferIssuer(clerkCfg.jwksUrl);
    if (!clerkCfg.jwksUrl || !issuer) {
      throw new Error("Clerk authentication requires CLERK_JWKS_URL and CLERK_ISSUER");
    }

    super({
      secretOrKeyProvider: passportJwtSecret({
        cache: true,
        rateLimit: true,
        jwksRequestsPerMinute: 10,
        jwksUri: clerkCfg.jwksUrl,
      }) as SecretOrKeyProvider,
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      algorithms: ["RS256"],
      issuer,
      audience: clerkCfg.audience,
      ignoreExpiration: false,
      passReqToCallback: true,
    });
    this.clerkClient = createClerkClient({ secretKey: clerkCfg.secretKey });
  }

  public async validate(request: Request, payload: ClerkJwtPayload): Promise<AuthenticatedUser> {
    const clerkCfg = this.configService.get<ICoreApiConfig["clerk"]>("clerk");
    if (payload.azp && clerkCfg.authorizedParties.length > 0 && !clerkCfg.authorizedParties.includes(payload.azp)) {
      throw new UnauthorizedException("Token was issued for an unauthorized application");
    }
    const sessionStatus = payload.sts ?? "active";
    if (sessionStatus !== "active" && sessionStatus !== "pending") {
      this.logger.warn({ sts: sessionStatus, sub: payload.sub, sid: payload.sid }, "Rejected Clerk session with unsupported status");
      throw new UnauthorizedException({
        code: SESSION_INACTIVE_CODE,
        message: "Your session has ended. Please sign in again.",
      });
    }
    if (sessionStatus === "pending") {
      this.logger.warn({ sub: payload.sub, sid: payload.sid, org: payload.o?.id ?? null }, "Clerk session is pending");
    }

    const authUser = new AuthenticatedUser();
    authUser.sessionStatus = sessionStatus;
    authUser.clerkUserId = payload.sub;
    authUser.clerkSessionId = payload.sid;
    authUser.clerkOrgId = payload.o?.id;
    authUser.clerkOrgRole = payload.o?.rol;
    authUser.roles = [];
    authUser.locationIds = [];
    authUser.hasOrgWideAccess = false;

    if (payload.email) {
      authUser.email = payload.email;
      authUser.firstName = payload.firstName;
      authUser.lastName = payload.lastName;
      authUser.imageUrl = payload.imageUrl;
    } else {
      await this.enrichFromClerk(authUser, payload.sub);
    }

    if (!authUser.email) {
      throw new UnauthorizedException("Unable to resolve an email address for this Clerk account");
    }

    const dbUser = await this.userRepo.findOne({ where: { clerkUserId: payload.sub } });
    if (dbUser) {
      if (!dbUser.isActive) {
        throw new UnauthorizedException("User account is inactive");
      }
      authUser.dbUserId = dbUser.id;

      // Active org: prefer the X-Active-Org request header; otherwise use the earliest-joined active membership.
      const headerOrgId = request.headers['x-active-org'] as string | undefined;
      let activeOrgId: string | undefined;
      if (headerOrgId) {
        activeOrgId = headerOrgId;
      } else {
        const firstMembership = await this.orgMemberRepo.findOne({
          where: { userId: dbUser.id, status: 'active' },
          order: { joinedAt: 'ASC' },
        });
        activeOrgId = firstMembership?.organizationId;
      }
      authUser.organizationId = activeOrgId;

      const [superAdminRole, orgMember, managedBranch] = await Promise.all([
        this.userRoleRepo.findOne({
          where: { userId: dbUser.id },
          relations: ['role'],
        }),
        activeOrgId
          ? this.orgMemberRepo.findOne({ where: { userId: dbUser.id, organizationId: activeOrgId, status: 'active' }, relations: ['role'] })
          : Promise.resolve(null),
        this.branchRepo.findOne({ where: { userId: dbUser.id, isActive: true } }),
      ]);

      // SuperAdmin is a system-level role kept in user_roles; all others are org-scoped via org_members.
      const roles: ERole[] = [];
      if (superAdminRole?.role?.name === ERole.SuperAdmin) {
        roles.push(ERole.SuperAdmin);
      }
      if (orgMember?.role?.name) {
        roles.push(orgMember.role.name as ERole);
      }
      authUser.roles = [...new Set(roles)];

      const isAdministrator = authUser.roles.some((role) =>
        role === ERole.SuperAdmin || role === ERole.OrgAdmin);

      if (isAdministrator) {
        authUser.hasOrgWideAccess = true;
      } else if (orgMember?.locationId) {
        // Location-scoped member (e.g. branch_manager) — load their assigned location.
        const assignedLocation = await this.locationRepo.findOne({
          where: { id: orgMember.locationId, organizationId: activeOrgId, isActive: true },
          select: ['id'],
        });
        authUser.locationIds = assignedLocation ? [assignedLocation.id] : [];
        authUser.hasOrgWideAccess = false;
      } else {
        authUser.hasOrgWideAccess = false;
      }

      if (managedBranch && !authUser.hasOrgWideAccess) {
        authUser.branchId = managedBranch.id;
        const branchLocs = await this.locationRepo.find({
          where: {
            branchId: managedBranch.id,
            organizationId: activeOrgId,
            isActive: true,
          },
          select: ['id'],
        });
        authUser.locationIds = [...new Set([
          ...authUser.locationIds,
          ...branchLocs.map((location) => location.id),
        ])];
      }
    }

    return authUser;
  }

  private async enrichFromClerk(authUser: AuthenticatedUser, clerkUserId: string): Promise<void> {
    const clerkUser = await this.clerkClient.users.getUser(clerkUserId);
    const emails = clerkUser.emailAddresses;
    const chosen = emails.find((ea) => ea.id === clerkUser.primaryEmailAddressId) ?? emails.find((ea) => ea.verification?.status === "verified");
    authUser.email = chosen?.emailAddress;
    authUser.firstName = clerkUser.firstName ?? undefined;
    authUser.lastName = clerkUser.lastName ?? undefined;
    authUser.imageUrl = clerkUser.imageUrl ?? undefined;
  }
}
