import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Зовнішній ключ device_sessions.user_id → users.id (ON DELETE CASCADE).
 * Перед додаванням ключа видаляються осиротілі сесії без користувача.
 */
export class DeviceSessionUserFk1794300000000 implements MigrationInterface {
  name = 'DeviceSessionUserFk1794300000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`DELETE FROM "device_sessions" WHERE "user_id" NOT IN (SELECT "id" FROM "users")`);
    await q.query(`ALTER TABLE "device_sessions" ADD CONSTRAINT "FK_device_sessions_user" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "device_sessions" DROP CONSTRAINT "FK_device_sessions_user"`);
  }
}
