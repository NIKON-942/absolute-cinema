import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Підписка посилається на тариф через subscriptions.plan_id → subscription_plans.id.
 * Значення заповнюється з наявного tier, після чого колонку tier прибирають:
 * рівень тарифу тепер береться з plan.tier, тож єдине джерело істини - таблиця планів.
 */
export class SubscriptionPlanRef1794400000000 implements MigrationInterface {
  name = 'SubscriptionPlanRef1794400000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "subscriptions" ADD "plan_id" integer`);
    // Якщо для використаного рівня ще немає рядка плану (БД без сідінгу), створюємо його зі стандартними значеннями.
    await q.query(`INSERT INTO "subscription_plans" ("tier", "monthly_price", "yearly_price", "max_devices", "max_quality", "priority_support")
      SELECT t.tier, t.monthly, t.yearly, t.devices, t.quality::"public"."subscription_plans_max_quality_enum", t.priority
      FROM (VALUES
        ('basic'::"public"."subscription_plans_tier_enum", 4.99, 49.99, 1, '720p', false),
        ('plus'::"public"."subscription_plans_tier_enum", 9.99, 99.99, 2, '1080p', false),
        ('premium'::"public"."subscription_plans_tier_enum", 14.99, 149.99, 4, '1080p', true)
      ) AS t(tier, monthly, yearly, devices, quality, priority)
      WHERE t.tier::text IN (SELECT DISTINCT "tier"::text FROM "subscriptions")
      ON CONFLICT ("tier") DO NOTHING`);
    await q.query(`UPDATE "subscriptions" s SET "plan_id" = p."id" FROM "subscription_plans" p WHERE p."tier"::text = s."tier"::text`);
    await q.query(`ALTER TABLE "subscriptions" ALTER COLUMN "plan_id" SET NOT NULL`);
    await q.query(`ALTER TABLE "subscriptions" ADD CONSTRAINT "FK_subscriptions_plan" FOREIGN KEY ("plan_id") REFERENCES "subscription_plans"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`);
    await q.query(`CREATE INDEX "idx_subscription_plan" ON "subscriptions" ("plan_id")`);
    await q.query(`ALTER TABLE "subscriptions" DROP COLUMN "tier"`);
    await q.query(`DROP TYPE "public"."subscriptions_tier_enum"`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TYPE "public"."subscriptions_tier_enum" AS ENUM('basic', 'plus', 'premium')`);
    await q.query(`ALTER TABLE "subscriptions" ADD "tier" "public"."subscriptions_tier_enum"`);
    await q.query(`UPDATE "subscriptions" s SET "tier" = p."tier"::text::"public"."subscriptions_tier_enum" FROM "subscription_plans" p WHERE p."id" = s."plan_id"`);
    await q.query(`ALTER TABLE "subscriptions" ALTER COLUMN "tier" SET NOT NULL`);
    await q.query(`DROP INDEX "public"."idx_subscription_plan"`);
    await q.query(`ALTER TABLE "subscriptions" DROP CONSTRAINT "FK_subscriptions_plan"`);
    await q.query(`ALTER TABLE "subscriptions" DROP COLUMN "plan_id"`);
  }
}
