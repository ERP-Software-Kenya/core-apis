/**
 * Unified ERP E2E runner — single entry point for all integration flows.
 *
 * Run:  npm run e2e
 *
 * Suites (run sequentially, each with its own isolated org):
 *  1. Onboarding    — user creation, org onboard, OrgAdmin membership, idempotency
 *  2. Membership    — invitation accept, idempotent re-accept, expired/revoked/wrong-email guards
 *  3. Branch+Stock  — location access control, stock add, POS bill complete, inventory deduction
 *  4. Purchase      — supplier → draft PO → receive → allocate
 *  5. Quotation     — draft → update → revise → convert + all conflict guardrails
 *  6. Order         — COD delivery order → pack → dispatch → OTP confirmation → delivered
 */
import 'dotenv/config';
import { createHash, randomBytes } from 'crypto';
import * as bcrypt from 'bcrypt';
import { BadRequestException, ConflictException, ForbiddenException, GoneException } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../../app.module';
import { CqrsMediator } from '../../common';
import {
  BILL_REPO, INVENTORY_REPO, ORDER_REPO, ORGANIZATION_SETTING_REPO, PURCHASE_ORDER_REPO,
  QUOTATION_REPO, TRIP_STOP_REPO,
} from '../../application/constants';
import { IOrganizationSettingRepo } from '../../application/modules/billing-settings/i-organization-setting.repo';
import { OnboardOrganizationCommand } from '../../application/modules/auth/commands';
import { AcceptInvitationCommand } from '../../application/modules/organization-members/commands';
import { CreateBranchCommand } from '../../application/modules/branches/commands';
import { CreateLocationCommand } from '../../application/modules/locations/commands';
import { CreateProductCommand } from '../../application/modules/products/commands';
import { CreateUserRoleCommand } from '../../application/modules/user-roles/commands';
import { CreateInventoryCommand } from '../../application/modules/inventory/commands';
import { AddStockCommand } from '../../application/modules/stock-movements/commands';
import { CreateBillCommand, CreateBillItemCommand, TransitionBillStatusCommand } from '../../application/modules/bills/commands';
import { CreateCustomerCommand } from '../../application/modules/customers/commands';
import { CreateSupplierCommand } from '../../application/modules/suppliers/commands';
import {
  CreatePurchaseOrderCommand, CreatePurchaseOrderItemInput,
  ReceivePurchaseOrderCommand, AllocatePurchaseOrderCommand,
} from '../../application/modules/purchase-orders/commands';
import {
  CreateQuotationCommand, UpdateQuotationCommand,
  ReviseQuotationCommand, ConvertToOrderCommand,
} from '../../application/modules/quotations/commands';
import {
  GetQuotationRevisionsQuery,
} from '../../application/modules/quotations/queries';
import { CreateOrderCommand, CreateOrderItemInput } from '../../application/modules/orders/commands';
import { FulfillFromStoreCommand } from '../../application/modules/order-operations/commands';
import {
  CreateMultiStopTripCommand, TripStopInput,
  InitiateDeliveryOtpCommand, ConfirmDeliveryOtpCommand,
} from '../../application/modules/trip-operations/commands';
import { CreateDriverCommand } from '../../application/modules/drivers/commands';
import { CreateVehicleCommand } from '../../application/modules/vehicles/commands';
import { OrderDispatchPaymentService } from '../../application/shared/services/order-dispatch-payment.service';
import { IInventoryRepo } from '../../application/modules/inventory';
import { IBillRepo } from '../../application/modules/bills';
import { IOrderRepo } from '../../application/modules/orders/i-order.repo';
import { ITripStopRepo } from '../../application/modules/trip-operations/repositories/i-trip-stop.repo';
import { IQuotationRepo } from '../../application/modules/quotations/i-quotation.repo';
import { assertLocationAccess } from '../../common/auth/location-access.util';
import { AuthenticatedUser } from '../../common/auth/types/authenticated-user';
import {
  EBillStatus, ELocationType, EOrganizationInvitationStatus, EPaymentTiming, ESaleType,
  ERole, FuelTypeEntity, OrganizationEntity, OrganizationInvitationEntity,
  RoleEntity, UserEntity, VehicleBrandEntity, VehicleTypeEntity,
} from '../../infrastructure/persistence/entities';
import { PurchaseItemEntity } from '../../infrastructure/persistence/entities/purchase-item.entity';
import { EPaymentMethod } from '../../infrastructure/persistence/entities/bill.entity';
import { EOrderStatus } from '../../application/shared/enums/e-order-status';
import { EFulfillmentMode } from '../../application/shared/enums/e-fulfillment-mode';
import { ETripStopStatus } from '../../application/shared/enums/e-trip-stop-status';
import { ETripStatus } from '../../application/shared/enums/e-trip-status';
import { SeedingService } from '../../infrastructure/persistence/seeds';

const TEST_OTP = '123456';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

async function assertRejects(fn: () => Promise<unknown>, msg: string, check?: (e: unknown) => boolean): Promise<void> {
  try {
    await fn();
    throw new Error(`FAIL: expected rejection — ${msg}`);
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('FAIL:')) throw e;
    if (check && !check(e)) throw new Error(`FAIL: wrong error type for "${msg}" — got ${(e as Error).constructor?.name}: ${(e as Error).message}`);
  }
}

function step(label: string): void {
  console.log(`  → ${label}`);
}

// ─── Suite 1: Onboarding ──────────────────────────────────────────────────────

async function runOnboardingFlow(mediator: CqrsMediator, ds: DataSource): Promise<void> {
  console.log('\n[Suite 1] Onboarding');
  const ts = Date.now();

  const user = await ds.getRepository(UserEntity).save(
    ds.getRepository(UserEntity).create({
      email: `e2e-onboard-${ts}@test.local`,
      clerkUserId: `clerk_onboard_${ts}`,
      isActive: true,
    }),
  );

  step('1a — onboard org: creates org + OrgAdmin membership');
  const result = await mediator.execute<OnboardOrganizationCommand, any>(
    Object.assign(new OnboardOrganizationCommand(), {
      clerkUserId: user.clerkUserId,
      dbUserId: user.id,
      name: `E2E Onboard Org ${ts}`,
      clerkOrgId: `org_e2e_${ts}`,
    }),
  );
  assert(result.organization.id, 'org id present');
  assert(result.membership.status === 'active', 'membership active');
  assert(result.roleName === ERole.OrgAdmin, 'role is OrgAdmin');

  step('1b — idempotent re-onboard returns same org');
  const result2 = await mediator.execute<OnboardOrganizationCommand, any>(
    Object.assign(new OnboardOrganizationCommand(), {
      clerkUserId: user.clerkUserId,
      dbUserId: user.id,
      name: `DUPLICATE NAME ${ts}`,
      clerkOrgId: `org_e2e_${ts}`,
    }),
  );
  assert(result2.organization.id === result.organization.id, 'same org on duplicate clerkOrgId');

  console.log('  ✓ Suite 1 passed');
}

// ─── Suite 2: Membership ──────────────────────────────────────────────────────

async function runMembershipFlow(mediator: CqrsMediator, ds: DataSource): Promise<void> {
  console.log('\n[Suite 2] Membership — invitation accept');
  const ts = Date.now();

  const org = await ds.getRepository(OrganizationEntity).save(
    ds.getRepository(OrganizationEntity).create({ name: `E2E Invite Org ${ts}`, isActive: true }),
  );
  const inviter = await ds.getRepository(UserEntity).save(
    ds.getRepository(UserEntity).create({
      email: `inviter-${ts}@test.local`,
      clerkUserId: `clerk_inviter_${ts}`,
      isActive: true,
    }),
  );
  const orgAdminRole = await ds.getRepository(RoleEntity).findOneOrFail({ where: { name: ERole.OrgAdmin } });
  const inviteeEmail = `invitee-${ts}@test.local`;

  const seedInvitation = async (overrides: Partial<OrganizationInvitationEntity>, rawToken: string) => {
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    return ds.getRepository(OrganizationInvitationEntity).save(
      ds.getRepository(OrganizationInvitationEntity).create({
        organizationId: org.id,
        email: inviteeEmail,
        emailNormalized: inviteeEmail,
        roleId: orgAdminRole.id,
        invitedByUserId: inviter.id,
        tokenHash,
        status: EOrganizationInvitationStatus.Pending,
        expiresAt: new Date(Date.now() + 3_600_000),
        lastSentAt: new Date(),
        sendCount: 1,
        ...overrides,
      }),
    );
  };

  step('2a — accept valid invitation → org_member created');
  const rawToken = randomBytes(32).toString('base64url');
  await seedInvitation({}, rawToken);
  const accepted = await mediator.execute<AcceptInvitationCommand, any>(
    Object.assign(new AcceptInvitationCommand(), {
      rawToken,
      authenticatedEmail: inviteeEmail,
      clerkUserId: `clerk_invitee_${ts}`,
      firstName: 'E2E',
      lastName: 'Invitee',
    }),
  );
  assert(accepted.membership.status === 'active', 'membership active after accept');
  assert(accepted.organization.id === org.id, 'org id matches');

  step('2b — re-accept is idempotent');
  const reAccepted = await mediator.execute<AcceptInvitationCommand, any>(
    Object.assign(new AcceptInvitationCommand(), {
      rawToken,
      authenticatedEmail: inviteeEmail,
      clerkUserId: `clerk_invitee_${ts}`,
    }),
  );
  assert(reAccepted.membership.id === accepted.membership.id, 'same membership returned on re-accept');

  step('2c — expired invitation → GoneException');
  const expiredToken = randomBytes(32).toString('base64url');
  await seedInvitation({ expiresAt: new Date(Date.now() - 1000), status: EOrganizationInvitationStatus.Expired }, expiredToken);
  await assertRejects(
    () => mediator.execute(Object.assign(new AcceptInvitationCommand(), {
      rawToken: expiredToken, authenticatedEmail: inviteeEmail, clerkUserId: `clerk_exp_${ts}`,
    })),
    'expired token',
    (e) => e instanceof GoneException,
  );

  step('2d — revoked invitation → GoneException');
  const revokedToken = randomBytes(32).toString('base64url');
  await seedInvitation({ status: EOrganizationInvitationStatus.Revoked }, revokedToken);
  await assertRejects(
    () => mediator.execute(Object.assign(new AcceptInvitationCommand(), {
      rawToken: revokedToken, authenticatedEmail: inviteeEmail, clerkUserId: `clerk_rev_${ts}`,
    })),
    'revoked token',
    (e) => e instanceof GoneException,
  );

  step('2e — wrong email → ForbiddenException');
  const wrongEmailToken = randomBytes(32).toString('base64url');
  await seedInvitation({}, wrongEmailToken);
  await assertRejects(
    () => mediator.execute(Object.assign(new AcceptInvitationCommand(), {
      rawToken: wrongEmailToken, authenticatedEmail: `wrong-${ts}@test.local`, clerkUserId: `clerk_wrong_${ts}`,
    })),
    'wrong email',
    (e) => e instanceof ForbiddenException,
  );

  console.log('  ✓ Suite 2 passed');
}

// ─── Suite 3: Branch + Stock + POS ───────────────────────────────────────────

async function runBranchStockFlow(mediator: CqrsMediator, ds: DataSource, inventoryRepo: IInventoryRepo, orgSettingRepo: IOrganizationSettingRepo): Promise<void> {
  console.log('\n[Suite 3] Branch + Stock + POS');
  const ts = Date.now();

  const org = await ds.getRepository(OrganizationEntity).save(
    ds.getRepository(OrganizationEntity).create({ name: `E2E Branch Org ${ts}`, isActive: true }),
  );
  const bmRole = await ds.getRepository(RoleEntity).findOneOrFail({ where: { name: ERole.BranchManager } });
  const user = await ds.getRepository(UserEntity).save(
    ds.getRepository(UserEntity).create({ email: `bm-${ts}@test.local`, clerkUserId: `clerk_bm_${ts}`, isActive: true }),
  );

  step('3a — create org tree: 2 branches, 3 locations');
  const branchA = await mediator.execute<CreateBranchCommand, any>(
    Object.assign(new CreateBranchCommand(), { organizationId: org.id, name: 'Branch A', locationIds: [] }),
  );
  const storeA = await mediator.execute<CreateLocationCommand, any>(
    Object.assign(new CreateLocationCommand(), { organizationId: org.id, branchId: branchA.id, name: 'Store A', type: ELocationType.Store }),
  );
  const warehouseA = await mediator.execute<CreateLocationCommand, any>(
    Object.assign(new CreateLocationCommand(), { organizationId: org.id, branchId: branchA.id, name: 'Warehouse A', type: ELocationType.Warehouse }),
  );
  const branchB = await mediator.execute<CreateBranchCommand, any>(
    Object.assign(new CreateBranchCommand(), { organizationId: org.id, name: 'Branch B', locationIds: [] }),
  );
  const storeB = await mediator.execute<CreateLocationCommand, any>(
    Object.assign(new CreateLocationCommand(), { organizationId: org.id, branchId: branchB.id, name: 'Store B', type: ELocationType.Store }),
  );
  await mediator.execute<CreateUserRoleCommand, any>(
    Object.assign(new CreateUserRoleCommand(), {
      userId: user.id, roleId: bmRole.id, branchId: branchA.id,
      organizationId: org.id, callerIsSuperAdmin: true,
    }),
  );
  const product = await mediator.execute<CreateProductCommand, any>(
    Object.assign(new CreateProductCommand(), { organizationId: org.id, name: `Product ${ts}`, sku: `SKU-${ts}`, retailPrice: 100 }),
  );

  step('3b — location access: branchA user blocked from storeB');
  const bmUser = Object.assign(new AuthenticatedUser(), {
    dbUserId: user.id, organizationId: org.id, roles: [ERole.BranchManager],
    branchId: branchA.id, locationIds: [storeA.id, warehouseA.id], hasOrgWideAccess: false,
  });
  assertLocationAccess(bmUser, storeA.id);
  assertLocationAccess(bmUser, warehouseA.id);
  let blocked = false;
  try { assertLocationAccess(bmUser, storeB.id); } catch { blocked = true; }
  assert(blocked, 'cross-branch store B should be blocked');

  step('3c — add stock to warehouse (50) and store (10)');
  const whInv = await mediator.execute<CreateInventoryCommand, any>(
    Object.assign(new CreateInventoryCommand(), { organizationId: org.id, locationId: warehouseA.id, productId: product.id, reorderLevel: 5 }),
  );
  await mediator.execute<AddStockCommand, void>(
    Object.assign(new AddStockCommand(), { organizationId: org.id, inventoryId: whInv.id, locationId: warehouseA.id, productId: product.id, quantity: 50, performedById: user.id }),
  );
  const storeInv = await mediator.execute<CreateInventoryCommand, any>(
    Object.assign(new CreateInventoryCommand(), { organizationId: org.id, locationId: storeA.id, productId: product.id, reorderLevel: 2 }),
  );
  await mediator.execute<AddStockCommand, void>(
    Object.assign(new AddStockCommand(), { organizationId: org.id, inventoryId: storeInv.id, locationId: storeA.id, productId: product.id, quantity: 10, performedById: user.id }),
  );

  step('3d — initialize chart of accounts + accounting period');
  await orgSettingRepo.getOrCreateAsync(org.id);

  step('3e — complete POS bill (qty 3) → store drops 10→7, warehouse unchanged');
  const bill = await mediator.execute<CreateBillCommand, any>(
    Object.assign(new CreateBillCommand(), {
      organizationId: org.id, locationId: storeA.id, createdById: user.id,
      performedByRoles: [ERole.BranchManager],
      items: [Object.assign(new CreateBillItemCommand(), { productId: product.id, quantity: 3, unitPrice: 100, taxRate: 0, discountAmount: 0 })],
    }),
  );
  const completed = await mediator.execute<TransitionBillStatusCommand, any>(
    Object.assign(new TransitionBillStatusCommand(), { id: bill.id, status: EBillStatus.Completed, paymentMethod: EPaymentMethod.Cash, performedById: user.id }),
  );
  assert(completed.status === EBillStatus.Completed, 'bill completed');
  const updatedStore = await inventoryRepo.getAsync(storeInv.id);
  assert(Number(updatedStore.quantityOnHand) === 7, `store qty expected 7, got ${updatedStore.quantityOnHand}`);
  const unchanged = await inventoryRepo.getAsync(whInv.id);
  assert(Number(unchanged.quantityOnHand) === 50, `warehouse qty expected 50, got ${unchanged.quantityOnHand}`);

  step('3f — verify branch DB membership');
  const rows: { id: string; branch_id: string }[] = await ds.query(
    `SELECT id, branch_id FROM core.locations WHERE id = ANY($1)`,
    [[storeA.id, warehouseA.id, storeB.id]],
  );
  const byId = new Map(rows.map((r) => [r.id, r.branch_id]));
  assert(byId.get(storeA.id) === branchA.id, 'store A → branchA');
  assert(byId.get(warehouseA.id) === branchA.id, 'warehouse A → branchA');
  assert(byId.get(storeB.id) === branchB.id, 'store B → branchB');

  console.log('  ✓ Suite 3 passed');
}

// ─── Suite 4: Purchase Order ──────────────────────────────────────────────────

async function runPurchaseFlow(mediator: CqrsMediator, ds: DataSource, orgSettingRepo: IOrganizationSettingRepo): Promise<void> {
  console.log('\n[Suite 4] Purchase Order');
  const ts = Date.now();

  const org = await ds.getRepository(OrganizationEntity).save(
    ds.getRepository(OrganizationEntity).create({ name: `E2E PO Org ${ts}`, isActive: true }),
  );
  const user = await ds.getRepository(UserEntity).save(
    ds.getRepository(UserEntity).create({ email: `po-user-${ts}@test.local`, clerkUserId: `clerk_po_${ts}`, isActive: true }),
  );

  step('4a — initialize chart of accounts + accounting period');
  await orgSettingRepo.getOrCreateAsync(org.id);

  step('4b — create supplier');
  const supplier = await mediator.execute<CreateSupplierCommand, any>(
    Object.assign(new CreateSupplierCommand(), { organizationId: org.id, name: `Supplier ${ts}`, phone: '9876543210' }),
  );
  assert(supplier.id, 'supplier id present');

  step('4c — create purchase order');
  const product = await mediator.execute<CreateProductCommand, any>(
    Object.assign(new CreateProductCommand(), { organizationId: org.id, name: `PO Product ${ts}`, sku: `PO-${ts}`, retailPrice: 50 }),
  );
  const po = await mediator.execute<CreatePurchaseOrderCommand, any>(
    Object.assign(new CreatePurchaseOrderCommand(), {
      organizationId: org.id, supplierId: supplier.id, createdById: user.id,
      items: [Object.assign(new CreatePurchaseOrderItemInput(), { productId: product.id, quantityOrdered: 20, unitCost: 40 })],
    }),
  );
  assert(po.id, 'PO id present');
  assert(po.poNumber?.startsWith('PO-'), `PO number format: ${po.poNumber}`);

  step('4d — receive all items');
  const purchaseItems = await ds.getRepository(PurchaseItemEntity).find({ where: { purchaseOrderId: po.id } });
  assert(purchaseItems.length === 1, 'one purchase item exists');
  const received = await mediator.execute<ReceivePurchaseOrderCommand, any>(
    Object.assign(new ReceivePurchaseOrderCommand(), {
      purchaseOrderId: po.id, organizationId: org.id, performedById: user.id,
      items: [{ purchaseItemId: purchaseItems[0].id, quantityReceived: 20 }],
    }),
  );
  const receivedStatuses = ['received', 'partially_received'];
  assert(receivedStatuses.includes(received.status), `expected received/partially_received got ${received.status}`);

  step('4e — allocate to warehouse location');
  const branch = await mediator.execute<CreateBranchCommand, any>(
    Object.assign(new CreateBranchCommand(), { organizationId: org.id, name: 'PO Branch', locationIds: [] }),
  );
  const store = await mediator.execute<CreateLocationCommand, any>(
    Object.assign(new CreateLocationCommand(), { organizationId: org.id, branchId: branch.id, name: 'PO Store', type: ELocationType.Store }),
  );
  await mediator.execute<CreateInventoryCommand, any>(
    Object.assign(new CreateInventoryCommand(), { organizationId: org.id, locationId: store.id, productId: product.id, reorderLevel: 0 }),
  );
  const allocated = await mediator.execute<AllocatePurchaseOrderCommand, any>(
    Object.assign(new AllocatePurchaseOrderCommand(), {
      purchaseOrderId: po.id, organizationId: org.id, performedById: user.id,
      allocations: [{ purchaseItemId: purchaseItems[0].id, locationId: store.id, quantity: 20 }],
    }),
  );
  const allocatedStatuses = ['allocated', 'partially_allocated'];
  assert(allocatedStatuses.includes(allocated.status), `expected allocated got ${allocated.status}`);

  console.log('  ✓ Suite 4 passed');
}

// ─── Suite 5: Quotation ───────────────────────────────────────────────────────

async function runQuotationFlow(mediator: CqrsMediator, ds: DataSource, quotationRepo: IQuotationRepo): Promise<void> {
  console.log('\n[Suite 5] Quotation lifecycle');
  const ts = Date.now();

  const org = await ds.getRepository(OrganizationEntity).save(
    ds.getRepository(OrganizationEntity).create({ name: `E2E Quote Org ${ts}`, isActive: true }),
  );
  const staff = await ds.getRepository(UserEntity).save(
    ds.getRepository(UserEntity).create({ email: `q-staff-${ts}@test.local`, clerkUserId: `clerk_qst_${ts}`, isActive: true }),
  );
  const branch = await mediator.execute<CreateBranchCommand, any>(
    Object.assign(new CreateBranchCommand(), { organizationId: org.id, name: 'Quote Branch', locationIds: [] }),
  );
  const store = await mediator.execute<CreateLocationCommand, any>(
    Object.assign(new CreateLocationCommand(), { organizationId: org.id, branchId: branch.id, name: 'Quote Store', type: ELocationType.Store }),
  );
  const customer = await mediator.execute<CreateCustomerCommand, any>(
    Object.assign(new CreateCustomerCommand(), {
      organizationId: org.id, name: `Acme ${ts}`,
      phoneNumber: `98${Math.floor(10_000_000 + Math.random() * 90_000_000)}`,
      email: `acme-${ts}@test.local`,
    }),
  );
  const p1 = await mediator.execute<CreateProductCommand, any>(
    Object.assign(new CreateProductCommand(), { organizationId: org.id, name: `Pump ${ts}`, sku: `PUMP-${ts}`, retailPrice: 118 }),
  );
  const p2 = await mediator.execute<CreateProductCommand, any>(
    Object.assign(new CreateProductCommand(), { organizationId: org.id, name: `Filter ${ts}`, sku: `FILTER-${ts}`, retailPrice: 105 }),
  );

  step('5a — create draft v1 with 18%+5% tax-inclusive lines (total 551)');
  const q1 = await mediator.execute<CreateQuotationCommand, any>(
    Object.assign(new CreateQuotationCommand(), {
      organizationId: org.id, locationId: store.id, customerId: customer.id, createdByUserId: staff.id,
      items: [
        { productId: p1.id, quantity: 2, unitPriceInclusive: 118, taxRate: 18 },
        { productId: p2.id, quantity: 3, unitPriceInclusive: 105, taxRate: 5 },
      ],
    }),
  );
  assert(q1.quoteNumber.startsWith('QT-'), 'quote number format');
  assert(q1.status === 'DRAFT', 'initial status DRAFT');
  assert(q1.versionNumber === 1, 'version 1');
  assert(Number(q1.subtotal) === 500, `subtotal 500 got ${q1.subtotal}`);
  assert(Number(q1.taxAmount) === 51, `tax 51 got ${q1.taxAmount}`);
  assert(Number(q1.totalAmount) === 551, `total 551 got ${q1.totalAmount}`);

  step('5b — update v1 quantities → total 459');
  const updated = await mediator.execute<UpdateQuotationCommand, any>(
    Object.assign(new UpdateQuotationCommand(), {
      id: q1.id, organizationId: org.id,
      items: [
        { productId: p1.id, quantity: 3, unitPriceInclusive: 118, taxRate: 18 },
        { productId: p2.id, quantity: 1, unitPriceInclusive: 105, taxRate: 5 },
      ],
    }),
  );
  assert(Number(updated.totalAmount) === 459, `updated total 459 got ${updated.totalAmount}`);

  step('5c — revise → v2 (v1 becomes SUPERSEDED)');
  const q2 = await mediator.execute<ReviseQuotationCommand, any>(
    Object.assign(new ReviseQuotationCommand(), { id: q1.id, organizationId: org.id, createdByUserId: staff.id }),
  );
  assert(q2.versionNumber === 2, 'version 2');
  assert(q2.isLatest === true, 'v2 is latest');
  const freshV1 = await quotationRepo.getAsync(q1.id);
  assert(freshV1?.status === 'SUPERSEDED', 'v1 superseded');
  assert(freshV1?.isLatest === false, 'v1 not latest');

  step('5d — revisions query returns full lineage');
  const revisions = await mediator.execute<GetQuotationRevisionsQuery, any>(
    Object.assign(new GetQuotationRevisionsQuery(), { id: q2.id }),
  );
  assert(revisions.length === 2, `2 revisions expected, got ${revisions.length}`);
  assert(revisions[0].versionNumber === 1 && revisions[1].versionNumber === 2, 'ordered v1→v2');

  step('5e — convert v2 to sales order');
  const order = await mediator.execute<ConvertToOrderCommand, any>(
    Object.assign(new ConvertToOrderCommand(), { id: q2.id, organizationId: org.id, fulfillmentMode: EFulfillmentMode.Pickup, fulfillmentLocationId: store.id, performedById: staff.id }),
  );
  assert(order.sourceQuotationId === q2.id, 'order linked to v2');
  const freshV2 = await quotationRepo.getAsync(q2.id);
  assert(freshV2?.status === 'CONVERTED', 'v2 CONVERTED');
  assert(freshV2?.convertedOrderId === order.id, 'convertedOrderId set');

  step('5f — guardrails: double-convert, revise-converted, revise-superseded, edit-converted');
  await assertRejects(
    () => mediator.execute(Object.assign(new ConvertToOrderCommand(), { id: q2.id, organizationId: org.id, fulfillmentMode: EFulfillmentMode.Pickup, fulfillmentLocationId: store.id, performedById: staff.id })),
    'double-convert blocked',
    (e) => e instanceof ConflictException || (e as any).message?.includes('already been converted'),
  );
  await assertRejects(
    () => mediator.execute(Object.assign(new ReviseQuotationCommand(), { id: q2.id, organizationId: org.id, createdByUserId: staff.id })),
    'revise converted blocked',
    (e) => e instanceof BadRequestException,
  );
  await assertRejects(
    () => mediator.execute(Object.assign(new ReviseQuotationCommand(), { id: q1.id, organizationId: org.id, createdByUserId: staff.id })),
    'revise superseded blocked',
    (e) => e instanceof BadRequestException,
  );
  await assertRejects(
    () => mediator.execute(Object.assign(new UpdateQuotationCommand(), { id: q2.id, organizationId: org.id, notes: 'should fail' })),
    'edit converted blocked',
    (e) => e instanceof BadRequestException,
  );

  console.log('  ✓ Suite 5 passed');
}

// ─── Suite 6: Order → Delivery ────────────────────────────────────────────────

async function runOrderDeliveryFlow(
  mediator: CqrsMediator, ds: DataSource,
  orderRepo: IOrderRepo, billRepo: IBillRepo,
  stopRepo: ITripStopRepo, dispatchPayment: OrderDispatchPaymentService,
  orgSettingRepo: IOrganizationSettingRepo,
): Promise<void> {
  console.log('\n[Suite 6] Order → delivery');
  const ts = Date.now();

  // Idempotent guard: ensure fulfillment columns exist (for environments running older migrations)
  await ds.query(`DO $$ BEGIN CREATE TYPE "core"."orders_fulfillment_mode_enum" AS ENUM('delivery','pickup'); EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
  await ds.query(`ALTER TABLE "core"."orders" ADD COLUMN IF NOT EXISTS "fulfillment_mode" "core"."orders_fulfillment_mode_enum" NOT NULL DEFAULT 'delivery'`);
  await ds.query(`ALTER TABLE "core"."orders" ADD COLUMN IF NOT EXISTS "fulfillment_location_id" uuid`);
  await ds.query(`UPDATE "core"."orders" SET "fulfillment_location_id" = "location_id" WHERE "fulfillment_location_id" IS NULL`);
  await ds.query(`DO $$ BEGIN ALTER TABLE "core"."orders" ADD CONSTRAINT "FK__orders__fulfillment_locations" FOREIGN KEY ("fulfillment_location_id") REFERENCES "core"."locations"("id") ON DELETE NO ACTION ON UPDATE NO ACTION; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);

  const org = await ds.getRepository(OrganizationEntity).save(
    ds.getRepository(OrganizationEntity).create({ name: `E2E Order Org ${ts}`, isActive: true }),
  );
  const staff = await ds.getRepository(UserEntity).save(
    ds.getRepository(UserEntity).create({ email: `order-staff-${ts}@test.local`, clerkUserId: `clerk_ostf_${ts}`, isActive: true }),
  );
  const branch = await mediator.execute<CreateBranchCommand, any>(
    Object.assign(new CreateBranchCommand(), { organizationId: org.id, name: 'Order Branch', locationIds: [] }),
  );
  const store = await mediator.execute<CreateLocationCommand, any>(
    Object.assign(new CreateLocationCommand(), { organizationId: org.id, branchId: branch.id, name: 'Order Store', type: ELocationType.Store }),
  );
  const warehouse = await mediator.execute<CreateLocationCommand, any>(
    Object.assign(new CreateLocationCommand(), { organizationId: org.id, branchId: branch.id, name: 'Order Warehouse', type: ELocationType.Warehouse }),
  );
  const product = await mediator.execute<CreateProductCommand, any>(
    Object.assign(new CreateProductCommand(), { organizationId: org.id, name: `Widget ${ts}`, sku: `WGT-${ts}`, retailPrice: 250 }),
  );
  const whInv = await mediator.execute<CreateInventoryCommand, any>(
    Object.assign(new CreateInventoryCommand(), { organizationId: org.id, locationId: warehouse.id, productId: product.id, reorderLevel: 5 }),
  );
  await mediator.execute<AddStockCommand, void>(
    Object.assign(new AddStockCommand(), { organizationId: org.id, inventoryId: whInv.id, locationId: warehouse.id, productId: product.id, quantity: 100, performedById: staff.id }),
  );
  const customer = await mediator.execute<CreateCustomerCommand, any>(
    Object.assign(new CreateCustomerCommand(), { organizationId: org.id, name: `Delivery Customer ${ts}`, email: `del-cust-${ts}@test.local`, phone: '9999999999', address: '12 Test Lane' }),
  );
  const driver = await mediator.execute<CreateDriverCommand, any>(
    Object.assign(new CreateDriverCommand(), { organizationId: org.id, userId: staff.id, firstName: 'E2E', lastName: 'Driver', phone: '8888888888', email: `driver-${ts}@test.local`, licenseNumber: `LIC-${ts}` }),
  );
  const vehicleType = (await ds.getRepository(VehicleTypeEntity).findOne({ where: {} })) ??
    (await ds.getRepository(VehicleTypeEntity).save(ds.getRepository(VehicleTypeEntity).create({ name: `Van ${ts}`, description: 'E2E' })));
  const vehicleBrand = (await ds.getRepository(VehicleBrandEntity).findOne({ where: {} })) ??
    (await ds.getRepository(VehicleBrandEntity).save(ds.getRepository(VehicleBrandEntity).create({ brandName: `Brand ${ts}` })));
  const fuelType = (await ds.getRepository(FuelTypeEntity).findOne({ where: {} })) ??
    (await ds.getRepository(FuelTypeEntity).save(ds.getRepository(FuelTypeEntity).create({ name: 'Diesel' })));
  const vehicle = await mediator.execute<CreateVehicleCommand, any>(
    Object.assign(new CreateVehicleCommand(), { vehicleNumber: `VEH-${ts}`, companyId: org.id, vehicleTypeId: vehicleType.id, brandId: vehicleBrand.id, fuelTypeId: fuelType.id }),
  );

  step('6a — initialize chart of accounts + accounting period');
  await orgSettingRepo.getOrCreateAsync(org.id);

  step('6b — create confirmed COD delivery order (2 line items)');
  const order = await mediator.execute<CreateOrderCommand, any>(
    Object.assign(new CreateOrderCommand(), {
      locationId: store.id, fulfillmentLocationId: warehouse.id,
      fulfillmentMode: EFulfillmentMode.Delivery, customerId: customer.id,
      status: EOrderStatus.Confirmed, subtotal: 500, taxAmount: 0, totalAmount: 500,
      paymentStatus: 'UNPAID', paymentTiming: EPaymentTiming.Cod, saleType: ESaleType.Normal,
      performedById: staff.id,
      items: [Object.assign(new CreateOrderItemInput(), { productId: product.id, quantity: 2, unitPrice: 250, taxAmount: 0 })],
    }),
  );
  assert(order.status === EOrderStatus.Confirmed, 'order confirmed');
  const bill = await billRepo.findBySourceOrderIdAsync(order.id);
  assert(bill?.paymentTiming === EPaymentTiming.Cod, 'bill is COD');

  step('6c — fulfill from store (pack)');
  const packed = await mediator.execute<FulfillFromStoreCommand, any>(
    Object.assign(new FulfillFromStoreCommand(), { orderId: order.id, userId: staff.id, organizationId: org.id }),
  );
  assert(packed.status === EOrderStatus.Packed, 'order packed');

  step('6d — COD payment gate allows dispatch');
  const payEval = await dispatchPayment.evaluateOrderAsync(order.id);
  assert(payEval.canDispatch, `COD should be dispatchable: ${payEval.blockReason ?? ''}`);

  step('6e — verify packed order appears in dispatch queue');
  const queue = await orderRepo.findPackedForDispatchPagedAsync({ organizationId: org.id, $page: 1, $perPage: 50 });
  assert(queue.items.some((r: any) => r.id === order.id), 'packed order in dispatch queue');

  step('6f — create delivery trip → order moves to in-transit');
  const trip = await mediator.execute<CreateMultiStopTripCommand, any>(
    Object.assign(new CreateMultiStopTripCommand(), {
      driverId: driver.id, vehicleId: vehicle.id, organizationId: org.id,
      stops: [Object.assign(new TripStopInput(), { orderId: order.id, sequence: 1 })],
    }),
  );
  const inTransit = await orderRepo.getAsync(order.id);
  assert(inTransit?.status === EOrderStatus.InTransit, `expected in_transit got ${inTransit?.status}`);

  step('6g — OTP: initiate, seed known hash, confirm');
  const stops = await stopRepo.findAllByTripAsync(trip.id);
  assert(stops.length === 1, 'one trip stop');
  const stop = stops[0];
  await mediator.execute(Object.assign(new InitiateDeliveryOtpCommand(), { tripId: trip.id, stopId: stop.id, driverUserId: driver.id }));
  const otpHash = await bcrypt.hash(TEST_OTP, 10);
  await stopRepo.updateOtpAsync(stop.id, otpHash, new Date(Date.now() + 10 * 60 * 1000));
  await mediator.execute<ConfirmDeliveryOtpCommand, boolean>(
    Object.assign(new ConfirmDeliveryOtpCommand(), { tripId: trip.id, stopId: stop.id, otp: TEST_OTP, driverUserId: driver.id }),
  );

  step('6h — verify delivered state across order, bill, trip stop, trip');
  const delivered = await orderRepo.getAsync(order.id);
  assert(delivered?.status === EOrderStatus.Delivered, `expected delivered got ${delivered?.status}`);
  const completedBill = await billRepo.findBySourceOrderIdAsync(order.id);
  assert(completedBill?.status === EBillStatus.Completed, `bill should be completed got ${completedBill?.status}`);
  const finalStops = await stopRepo.findAllByTripAsync(trip.id);
  assert(finalStops[0]?.status === ETripStopStatus.Delivered, 'trip stop delivered');
  const tripRow = await ds.query(`SELECT trip_status FROM core.trips WHERE id = $1`, [trip.id]);
  assert(tripRow[0]?.trip_status === ETripStatus.Completed, 'trip completed');

  console.log('  ✓ Suite 6 passed');
}

// ─── Main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log('╔═══════════════════════════════════════════╗');
  console.log('║   ERP Unified E2E Runner                  ║');
  console.log('╚═══════════════════════════════════════════╝\n');

  const moduleRef = await NestFactory.createApplicationContext(AppModule.forRoot(), { bufferLogs: true });

  try {
    // Apply seeds so roles, vehicle types, etc. are available before suites run
    const seeder = moduleRef.get(SeedingService);
    await seeder.runAsync();

    const mediator        = moduleRef.get(CqrsMediator);
    const dataSource      = moduleRef.get(DataSource);
    const inventoryRepo   = moduleRef.get<IInventoryRepo>(INVENTORY_REPO);
    const billRepo        = moduleRef.get<IBillRepo>(BILL_REPO);
    const orderRepo       = moduleRef.get<IOrderRepo>(ORDER_REPO);
    const stopRepo        = moduleRef.get<ITripStopRepo>(TRIP_STOP_REPO);
    const quotationRepo   = moduleRef.get<IQuotationRepo>(QUOTATION_REPO);
    const dispatchPayment = moduleRef.get(OrderDispatchPaymentService);
    const orgSettingRepo  = moduleRef.get<IOrganizationSettingRepo>(ORGANIZATION_SETTING_REPO);

    await runOnboardingFlow(mediator, dataSource);
    await runMembershipFlow(mediator, dataSource);
    await runBranchStockFlow(mediator, dataSource, inventoryRepo, orgSettingRepo);
    await runPurchaseFlow(mediator, dataSource, orgSettingRepo);
    await runQuotationFlow(mediator, dataSource, quotationRepo);
    await runOrderDeliveryFlow(mediator, dataSource, orderRepo, billRepo, stopRepo, dispatchPayment, orgSettingRepo);

    console.log('\n╔═══════════════════════════════════════════╗');
    console.log('║  ✅  ALL 6 E2E SUITES PASSED             ║');
    console.log('╚═══════════════════════════════════════════╝\n');
  } catch (err) {
    console.error('\n❌ E2E runner FAILED:', err);
    process.exitCode = 1;
  } finally {
    await moduleRef.close();
  }
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
