import { MigrationInterface, QueryRunner } from "typeorm";

export class Migration1796332647367 implements MigrationInterface {
    name = 'Migration1796332647367'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "core"."users" DROP CONSTRAINT "FK__users__organizations"`);
        await queryRunner.query(`ALTER TABLE "core"."users" DROP COLUMN "organization_id"`);
        await queryRunner.query(`ALTER TABLE "core"."org_members" ADD "location_id" uuid`);
        await queryRunner.query(`ALTER TABLE "core"."org_members" ADD CONSTRAINT "FK__org_members__locations" FOREIGN KEY ("location_id") REFERENCES "core"."locations"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "core"."org_members" DROP CONSTRAINT "FK__org_members__locations"`);
        await queryRunner.query(`ALTER TABLE "core"."org_members" DROP COLUMN "location_id"`);
        await queryRunner.query(`ALTER TABLE "core"."users" ADD "organization_id" uuid`);
        await queryRunner.query(`ALTER TABLE "core"."users" ADD CONSTRAINT "FK__users__organizations" FOREIGN KEY ("organization_id") REFERENCES "core"."organizations"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`);
    }

}
