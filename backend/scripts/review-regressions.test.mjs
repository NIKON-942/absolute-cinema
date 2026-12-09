import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

// Checked while the file loads, so no test or hook can ever run against another database.
if (process.env.ALLOW_SMOKE_FIXTURES !== 'true') throw new Error('Use an isolated test database');
if (process.env.DB_NAME !== 'cinema_review') throw new Error('Never run these fixtures on an application database');
const require = createRequire(import.meta.url);
require('reflect-metadata');
const { AppDataSource: db } = require('../dist/database/data-source.js');
const { AuthService } = require('../dist/modules/auth/auth.service.js');
const { UsersService } = require('../dist/modules/users/users.service.js');
const { PaymentsService, billingEnd, periodStart, unusedPortion } = require('../dist/modules/payments/payments.service.js');
const { MediaService } = require('../dist/modules/media/media.service.js');
const { UserEntity } = require('../dist/modules/users/user.entity.js');
const { SubscriptionEntity } = require('../dist/modules/payments/entities/subscription.entity.js');
const { PaymentTransactionEntity } = require('../dist/modules/payments/entities/payment-transaction.entity.js');
const { SubscriptionPlanEntity } = require('../dist/modules/payments/entities/subscription-plan.entity.js');
const { MovieEntity } = require('../dist/modules/media/entities/movie.entity.js');
const { GenreEntity } = require('../dist/modules/media/entities/genre.entity.js');
const { ActorEntity } = require('../dist/modules/media/entities/actor.entity.js');
const { CountryEntity } = require('../dist/modules/media/entities/country.entity.js');
const { DirectorEntity } = require('../dist/modules/media/entities/director.entity.js');
const { RatingEntity } = require('../dist/modules/media/entities/rating.entity.js');
const { WatchProgressEntity } = require('../dist/modules/media/entities/watch-progress.entity.js');
const { IsPassword } = require('../dist/common/validators/password.js');
const { validate } = require('class-validator');
const { isPublicAddress, downloadRemoteSource } = require('../dist/modules/media/remote-source.js');
const { validatePoster, validateUploadedVideo } = require('../dist/modules/media/upload-validation.js');
const repo = entity => db.getRepository(entity);
const config = { get: key => key === 'stripe' ? { enabled: false } : 'http://localhost' };
const mail = { sendWelcome() {}, sendPasswordReset() {}, sendReceipt() {} };
let auth, users, payments, media, testHead;
const removeUser = id => users.remove(id, testHead.id, em => payments.detachUser(em, id));

test('head administrator bootstrap, explicit promotion and migration rollback preserve existing accounts', async () => {
  const { spawnSync } = require('node:child_process');
  const { DataSource } = require('typeorm');
  const database = 'cinema_head_' + randomUUID().replaceAll('-', '');
  const email = 'head-bootstrap@example.com';
  const env = { ...process.env, DB_NAME: database, INITIAL_ADMIN_EMAIL: email, INITIAL_ADMIN_PASSWORD: 'isolated-head-password-12345' };
  const run = (file, args = [], success = true) => {
    const result = spawnSync(process.execPath, [join(process.cwd(), 'dist/database', file), ...args], { env, encoding: 'utf8' });
    if (result.error) throw result.error;
    assert.equal(result.status === 0, success, result.stderr + result.stdout);
    return result;
  };
  let isolated;
  await db.query(`CREATE DATABASE "${database}"`);
  try {
    run('run-migrations.js');
    run('bootstrap.js');
    run('bootstrap.js');
    isolated = new DataSource({ ...db.options, database });
    await isolated.initialize();
    const [initial] = await isolated.query('SELECT id, role, password_hash FROM users WHERE email = $1', [email]);
    assert.equal(initial.role, 'head_admin');
    assert.equal((await isolated.query('SELECT count(*)::int AS n FROM users'))[0].n, 1);
    while ((await isolated.query('SELECT name FROM migrations ORDER BY id DESC LIMIT 1'))[0].name !== 'HeadAdministrator1793990000000') {
      await isolated.undoLastMigration();
    }
    await isolated.undoLastMigration();
    assert.equal((await isolated.query('SELECT role FROM users WHERE id = $1', [initial.id]))[0].role, 'admin');
    run('run-migrations.js');
    await isolated.query("INSERT INTO users (email, name) VALUES ('viewer-bootstrap@example.com', 'Viewer')");
    await isolated.query("INSERT INTO users (email, name, role) VALUES ('other-admin@example.com', 'Other admin', 'admin')");
    env.INITIAL_ADMIN_EMAIL = 'missing@example.com';
    run('bootstrap.js', [], false);
    env.INITIAL_ADMIN_EMAIL = 'viewer-bootstrap@example.com';
    run('bootstrap.js', [], false);
    env.INITIAL_ADMIN_EMAIL = '  ' + email.toUpperCase() + '  ';
    env.INITIAL_ADMIN_PASSWORD = '';
    run('bootstrap.js');
    const [automatic] = await isolated.query('SELECT role, password_hash FROM users WHERE id = $1', [initial.id]);
    assert.equal(automatic.role, 'head_admin');
    assert.equal(automatic.password_hash, initial.password_hash);
    env.INITIAL_ADMIN_EMAIL = 'other-admin@example.com';
    run('bootstrap.js');
    assert.equal((await isolated.query("SELECT role FROM users WHERE email = 'other-admin@example.com'"))[0].role, 'admin', 'Repeated bootstrap does not create additional heads');
    env.INITIAL_ADMIN_EMAIL = email;
    await isolated.query("UPDATE users SET role = 'admin' WHERE id = $1", [initial.id]);
    run('promote-head-admin.js', ['--email', 'viewer-bootstrap@example.com'], false);
    run('promote-head-admin.js', ['--email', email]);
    run('promote-head-admin.js', ['--email', email]);
    run('bootstrap.js');
    const [promoted] = await isolated.query('SELECT role, password_hash FROM users WHERE id = $1', [initial.id]);
    assert.equal(promoted.role, 'head_admin');
    assert.equal(promoted.password_hash, initial.password_hash);
    await isolated.query('UPDATE users SET is_blocked = true WHERE id = $1', [initial.id]);
    run('bootstrap.js', [], false);
    run('promote-head-admin.js', ['--email', email], false);
  } finally {
    if (isolated?.isInitialized) await isolated.destroy();
    await db.query(`DROP DATABASE "${database}"`);
  }
});

before(async () => {
  await db.initialize();
  testHead = await repo(UserEntity).save({ email: randomUUID() + '@example.com', name: 'Fixture head administrator', role: 'head_admin' });
  users = new UsersService(repo(UserEntity), repo(SubscriptionEntity), db);
  auth = new AuthService({ sign: value => JSON.stringify(value) }, config, users, mail, repo(UserEntity));
  payments = new PaymentsService(config, mail, repo(SubscriptionPlanEntity), repo(SubscriptionEntity), repo(PaymentTransactionEntity));
  media = new MediaService(repo(MovieEntity), repo(GenreEntity), repo(ActorEntity), repo(CountryEntity), repo(DirectorEntity), repo(RatingEntity), repo(WatchProgressEntity), {});
  await repo(SubscriptionPlanEntity).upsert({ tier: 'basic', monthlyPrice: '4.99', yearlyPrice: '49.99', currency: 'usd' }, ['tier']);
});
after(async () => { if (db.isInitialized) await db.destroy(); });
const newUser = async () => (await auth.register({ email: `${randomUUID()}@example.com`, name: 'Test viewer', password: 'abcdefgh' })).user;

test('device_sessions and subscriptions are linked by foreign keys to users and plans', async () => {
  const fk = await db.query(`SELECT conname, confdeltype FROM pg_constraint WHERE conname IN ('FK_device_sessions_user', 'FK_subscriptions_plan')`);
  assert.deepEqual(Object.fromEntries(fk.map(row => [row.conname, row.confdeltype])), { FK_device_sessions_user: 'c', FK_subscriptions_plan: 'a' });
  assert.equal((await db.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'subscriptions' AND column_name = 'tier'`)).length, 0);
  const user = await newUser();
  await db.query('INSERT INTO device_sessions (user_id, device_id) VALUES ($1, $2)', [user.id, 'fk-device']);
  await assert.rejects(db.query('INSERT INTO device_sessions (user_id, device_id) VALUES ($1, $2)', [2147483000, 'fk-orphan']));
  await assert.rejects(db.query(`INSERT INTO subscriptions (user_id, plan_id, period) VALUES ($1, 2147483000, 'monthly')`, [user.id]));
  // сесії пристроїв зникають разом з користувачем навіть без явного видалення
  await db.query('DELETE FROM subscriptions WHERE user_id = $1', [user.id]);
  await db.query('DELETE FROM users WHERE id = $1', [user.id]);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM device_sessions WHERE user_id = $1', [user.id]))[0].n, 0);
});

test('administrative permissions validate actor and target and forbid self-management', async () => {
  const make = role => repo(UserEntity).save({ email: randomUUID() + '@example.com', name: 'Permission fixture', role });
  const admin = await make('admin'), peer = await make('admin'), viewer = await make('viewer');
  const forbidden = error => error.getStatus() === 403;
  try {
    await assert.rejects(users.setRole(viewer.id, 'admin', undefined), forbidden);
    await assert.rejects(users.setRole(viewer.id, 'admin', admin.id), forbidden);
    await assert.rejects(users.setRole(admin.id, 'head_admin', admin.id), forbidden);
    for (const target of [peer, testHead]) {
      await assert.rejects(users.setBlocked(target.id, true, admin.id), forbidden);
      await assert.rejects(users.remove(target.id, admin.id), forbidden);
    }
    await assert.rejects(users.setBlocked(admin.id, true, viewer.id), forbidden);
    for (const operation of [() => users.setRole(testHead.id, 'viewer', testHead.id), () => users.setBlocked(testHead.id, true, testHead.id), () => users.remove(testHead.id, testHead.id)]) {
      await assert.rejects(operation(), forbidden);
    }
    await users.setBlocked(viewer.id, true, admin.id);
    await users.setBlocked(viewer.id, false, admin.id);
    await users.setRole(viewer.id, 'head_admin', testHead.id);
    await users.setRole(viewer.id, 'viewer', testHead.id);
    await users.setRole(admin.id, 'viewer', testHead.id);
    await assert.rejects(users.setBlocked(peer.id, true, admin.id), forbidden, 'Demoted actors lose privileges immediately');
    await users.setBlocked(peer.id, true, testHead.id);
    await assert.rejects(users.setBlocked(viewer.id, true, peer.id), forbidden);
    await users.setBlocked(peer.id, false, testHead.id);
    await users.remove(viewer.id, peer.id);
  } finally {
    for (const user of [admin, peer, viewer]) if (await repo(UserEntity).existsBy({ id: user.id })) await removeUser(user.id);
  }
});

test('concurrent demotion, blocking and deletion preserve an active head administrator', async () => {
  for (const action of ['demote', 'block', 'delete']) {
    const heads = await Promise.all([1, 2].map(() => repo(UserEntity).save({ email: randomUUID() + '@example.com', name: 'Concurrent head', role: 'head_admin' })));
    try {
      await repo(UserEntity).update(testHead.id, { isBlocked: true });
      const act = (target, actor) => action === 'demote' ? users.setRole(target.id, 'admin', actor.id)
        : action === 'block' ? users.setBlocked(target.id, true, actor.id) : users.remove(target.id, actor.id);
      const results = await Promise.allSettled([act(heads[0], heads[1]), act(heads[1], heads[0])]);
      assert.equal(results.filter(result => result.status === 'fulfilled').length, 1, action);
      assert.equal(await repo(UserEntity).countBy({ role: 'head_admin', isBlocked: false }), 1, action);
      const survivor = await repo(UserEntity).findOneByOrFail({ role: 'head_admin', isBlocked: false });
      await assert.rejects(act(survivor, survivor), error => error.getStatus() === 403);
    } finally {
      await repo(UserEntity).update(testHead.id, { isBlocked: false });
      for (const user of heads) if (await repo(UserEntity).existsBy({ id: user.id })) await removeUser(user.id);
    }
  }
});

test('fifth failed login locks the account for an hour, including concurrent attempts', async () => {
  const user = await newUser();
  const attempts = await Promise.allSettled(Array.from({ length: 7 }, () => auth.login({ email: user.email, password: 'wrong' })));
  assert.ok(attempts.every(result => result.status === 'rejected'));
  let saved = await repo(UserEntity).findOneByOrFail({ id: user.id });
  assert.equal(saved.failedLoginAttempts, 5);
  assert.ok(saved.loginLockedUntil.getTime() > Date.now() + 59 * 60 * 1000);
  await assert.rejects(auth.login({ email: user.email, password: 'abcdefgh' }), /locked/);
  await assert.rejects(auth.login({ email: user.email, password: 'abcdefgh' }), error => error.getResponse().code === 'LOGIN_LOCKED');
  await repo(UserEntity).update(user.id, { loginLockedUntil: new Date(Date.now() - 1) });
  await auth.login({ email: user.email, password: 'abcdefgh' });
  saved = await repo(UserEntity).findOneByOrFail({ id: user.id });
  assert.equal(saved.failedLoginAttempts, 0);
  assert.equal(saved.loginLockedUntil, null);
});

test('only one concurrent reset can consume a token and revoke sessions', async () => {
  const user = await newUser(); const token = randomUUID();
  await repo(UserEntity).update(user.id, { resetTokenHash: createHash('sha256').update(token).digest('hex'), resetTokenExpiresAt: new Date(Date.now() + 60_000) });
  const results = await Promise.allSettled([
    auth.resetPassword({ token, newPassword: 'first-password' }),
    auth.resetPassword({ token, newPassword: 'second-password' }),
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const saved = await repo(UserEntity).findOneByOrFail({ id: user.id });
  assert.equal(saved.resetTokenHash, null); assert.equal(saved.tokenVersion, 1);
});

test('rating pagination executes in PostgreSQL and catalog preserves personalized fields', async () => {
  const user = await newUser();
  const movie = await repo(MovieEntity).save({ title: randomUUID(), year: 2026 });
  await repo(RatingEntity).save({ userId: user.id, movieId: movie.id, value: 9 });
  await media.toggleFavorite(movie.id, user.id);
  const result = await media.listMovies({ sort: 'rating', page: 1, limit: 20 }, user.id);
  const found = result.items.find(m => m.id === movie.id);
  assert.equal(found.userRating, 9); assert.equal(found.isFavorite, true);
  assert.equal((await users.list(String(user.id), 1, 20)).items.some(u => u.id === user.id), true);
  await media.removeMovie(movie.id);
  assert.equal(await repo(RatingEntity).countBy({ movieId: movie.id }), 0);
});

test('payment failure rolls back all writes; webhook retries and concurrent completions activate exactly once', async () => {
  const user = await newUser();
  const { checkoutUrl } = await payments.createCheckout(user.id, 'basic', 'monthly');
  const sessionId = checkoutUrl.split('/').at(-1);
  const manager = repo(PaymentTransactionEntity).manager;
  const original = manager.transaction;
  manager.transaction = callback => original.call(manager, async em => {
    const update = em.update.bind(em);
    em.update = async (entity, criteria, patch) => {
      const result = await update(entity, criteria, patch);
      if (entity === PaymentTransactionEntity && patch.status === 'paid') throw new Error('simulated DB failure after writes');
      return result;
    };
    return callback(em);
  });
  try { await assert.rejects(payments.complete(sessionId, user.id), /simulated DB/); }
  finally { manager.transaction = original; }
  assert.equal((await repo(PaymentTransactionEntity).findOneByOrFail({ sessionId })).status, 'pending');
  assert.equal(await repo(SubscriptionEntity).countBy({ userId: user.id, status: 'active' }), 0);
  await Promise.all([payments.complete(sessionId, user.id), payments.complete(sessionId, user.id)]);
  assert.equal(await repo(SubscriptionEntity).countBy({ userId: user.id, status: 'active' }), 1);
  await payments.cancelSubscription(user.id);
  assert.equal((await users.findWithSubscription(user.id)).hasActiveSubscription, true);
  assert.equal((await users.findWithSubscription(user.id)).activeSubscription.cancelAtPeriodEnd, true);
});

test('timeouts cancel orders with a reason; retry chain contains at most three Checkouts', async () => {
  const user = await newUser();
  let url = (await payments.createCheckout(user.id, 'basic', 'monthly')).checkoutUrl;
  for (let retry = 0; retry < 3; retry++) {
    const id = url.split('/').at(-1);
    const initial = await repo(PaymentTransactionEntity).findOneByOrFail({ sessionId: id });
    await repo(PaymentTransactionEntity).update(initial.id, { expiresAt: new Date(Date.now() - 1) });
    await payments.expireStalePendingOrders();
    const expired = await repo(PaymentTransactionEntity).findOneByOrFail({ id: initial.id });
    assert.equal(expired.status, 'cancelled'); assert.equal(expired.cancellationReason, 'expired');
    assert.equal(expired.retries, retry); assert.equal(+expired.createdAt, +initial.createdAt);
    assert.equal((await repo(SubscriptionEntity).findOneByOrFail({ id: initial.subscriptionId })).status, 'cancelled');
    if (retry === 2) await assert.rejects(payments.retry(user.id, id), /cannot be retried/);
    else {
      url = (await payments.retry(user.id, id)).checkoutUrl;
      await assert.rejects(payments.retry(user.id, id), /cannot be retried/);
      assert.equal((await repo(PaymentTransactionEntity).findOneByOrFail({ id: initial.id })).cancellationReason, 'expired');
    }
  }
  assert.equal(await repo(PaymentTransactionEntity).countBy({ userId: user.id }), 3);
});

test('user cancellation is owned, idempotent and concurrent retries cannot fork the chain', async () => {
  const user = await newUser(), other = await newUser();
  const id = (await payments.createCheckout(user.id, 'basic', 'monthly')).checkoutUrl.split('/').at(-1);
  await assert.rejects(payments.cancel(id, other.id), /Order not found/);
  await payments.cancel(id, user.id);
  await payments.cancel(id, user.id);
  const tx = await repo(PaymentTransactionEntity).findOneByOrFail({ sessionId: id });
  assert.equal(tx.status, 'cancelled'); assert.equal(tx.cancellationReason, 'user_cancelled');
  await assert.rejects(payments.complete(id, user.id), /cancelled/);
  const results = await Promise.allSettled([payments.retry(user.id, id), payments.retry(user.id, id)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(await repo(PaymentTransactionEntity).countBy({ retryOf: id }), 1);
});

test('provider failure stays failed after retry, and expiration callbacks keep their own reason', async () => {
  const user = await newUser();
  const id = (await payments.createCheckout(user.id, 'basic', 'monthly')).checkoutUrl.split('/').at(-1);
  const session = { id: 'cs_' + randomUUID(), status: 'complete', payment_status: 'unpaid', metadata: { sessionId: id } };
  await repo(PaymentTransactionEntity).update({ sessionId: id }, { stripeCheckoutId: session.id });
  payments.stripe = { checkout: { sessions: { retrieve: async () => session } }, webhooks: { constructEvent: b => JSON.parse(b) } };
  const event = type => Buffer.from(JSON.stringify({ type, data: { object: session } }));
  try {
    await payments.handleWebhook(event('checkout.session.async_payment_failed'), '');
    await payments.handleWebhook(event('checkout.session.async_payment_failed'), '');
    const failed = await repo(PaymentTransactionEntity).findOneByOrFail({ sessionId: id });
    assert.equal(failed.status, 'failed'); assert.equal(failed.cancellationReason, null);
    payments.stripe = null;
    const next = (await payments.retry(user.id, id)).checkoutUrl.split('/').at(-1);
    assert.equal((await repo(PaymentTransactionEntity).findOneByOrFail({ sessionId: id })).status, 'failed');
    session.id = 'cs_' + randomUUID(); session.status = 'expired'; session.metadata.sessionId = next;
    await repo(PaymentTransactionEntity).update({ sessionId: next }, { stripeCheckoutId: session.id });
    payments.stripe = { checkout: { sessions: { retrieve: async () => session } }, webhooks: { constructEvent: b => JSON.parse(b) } };
    await payments.handleWebhook(event('checkout.session.expired'), '');
    assert.equal((await repo(PaymentTransactionEntity).findOneByOrFail({ sessionId: next })).cancellationReason, 'expired');
  } finally { payments.stripe = null; }
});

test('timeout reconciles paid Checkout after a retrieve/expire race and duplicate webhooks activate once', async () => {
  const user = await newUser();
  const id = (await payments.createCheckout(user.id, 'basic', 'monthly')).checkoutUrl.split('/').at(-1);
  const start = Math.floor(Date.now() / 1000);
  const external = { id: 'sub_' + randomUUID(), metadata: { sessionId: id }, cancel_at_period_end: false,
    items: { data: [{ current_period_start: start, current_period_end: start + 3600 }] } };
  const session = { id: 'cs_' + randomUUID(), metadata: { sessionId: id }, subscription: external.id, status: 'open', payment_status: 'unpaid' };
  await repo(PaymentTransactionEntity).update({ sessionId: id }, { stripeCheckoutId: session.id, expiresAt: new Date(Date.now() - 1) });
  let receipts = 0;
  const originalReceipt = mail.sendReceipt;
  mail.sendReceipt = () => { receipts++; };
  payments.stripe = { checkout: { sessions: { retrieve: async () => ({ ...session }), expire: async () => {
    session.status = 'complete'; session.payment_status = 'paid'; throw new Error('Checkout already completed');
  } } }, subscriptions: { retrieve: async () => external }, webhooks: { constructEvent: b => JSON.parse(b) } };
  try {
    await payments.expireStalePendingOrders();
    assert.equal((await repo(PaymentTransactionEntity).findOneByOrFail({ sessionId: id })).status, 'paid');
    const payload = Buffer.from(JSON.stringify({ type: 'checkout.session.completed', data: { object: session } }));
    await Promise.all([payments.handleWebhook(payload, ''), payments.handleWebhook(payload, '')]);
    assert.equal(await repo(SubscriptionEntity).countBy({ userId: user.id, status: 'active' }), 1);
    assert.equal(receipts, 1);
  } finally { payments.stripe = null; mail.sendReceipt = originalReceipt; }
});

test('late provider confirmation restores an expired order but mock completion cannot bypass timeout', async () => {
  const user = await newUser();
  const id = (await payments.createCheckout(user.id, 'basic', 'monthly')).checkoutUrl.split('/').at(-1);
  await repo(PaymentTransactionEntity).update({ sessionId: id }, { expiresAt: new Date(Date.now() - 1) });
  await assert.rejects(payments.complete(id, user.id), /expired/);
  await payments.expireStalePendingOrders();
  const start = Math.floor(Date.now() / 1000);
  const session = { id: 'cs_' + randomUUID(), payment_status: 'paid', metadata: { sessionId: id }, subscription: 'sub_' + randomUUID() };
  await repo(PaymentTransactionEntity).update({ sessionId: id }, { stripeCheckoutId: session.id });
  payments.stripe = { subscriptions: { retrieve: async () => ({ id: session.subscription,
    items: { data: [{ current_period_start: start, current_period_end: start + 3600 }] } }) }, webhooks: { constructEvent: b => JSON.parse(b) } };
  try {
    await payments.handleWebhook(Buffer.from(JSON.stringify({ type: 'checkout.session.completed', data: { object: session } })), '');
    const tx = await repo(PaymentTransactionEntity).findOneByOrFail({ sessionId: id });
    assert.equal(tx.status, 'paid'); assert.equal(tx.cancellationReason, null);
    assert.equal(await repo(SubscriptionEntity).countBy({ userId: user.id, status: 'active' }), 1);
  } finally { payments.stripe = null; }
});

test('provider outages and processing payments stay pending; unrelated expiration cannot cancel an order', async () => {
  const user = await newUser();
  const id = (await payments.createCheckout(user.id, 'basic', 'monthly')).checkoutUrl.split('/').at(-1);
  const session = { id: 'cs_' + randomUUID(), metadata: { sessionId: id }, status: 'complete', payment_status: 'unpaid' };
  await repo(PaymentTransactionEntity).update({ sessionId: id }, { stripeCheckoutId: session.id, expiresAt: new Date(Date.now() - 1) });
  let unavailable = true, expirations = 0;
  payments.stripe = { checkout: { sessions: { retrieve: async () => {
    if (unavailable) throw new Error('simulated provider outage');
    return session;
  }, expire: async () => { expirations++; } } }, webhooks: { constructEvent: b => JSON.parse(b) } };
  try {
    await payments.expireStalePendingOrders();
    assert.equal((await repo(PaymentTransactionEntity).findOneByOrFail({ sessionId: id })).status, 'pending');
    unavailable = false;
    await payments.expireStalePendingOrders();
    assert.equal((await repo(PaymentTransactionEntity).findOneByOrFail({ sessionId: id })).status, 'pending');
    const payload = Buffer.from(JSON.stringify({ type: 'checkout.session.expired', data: { object: { ...session, id: 'cs_unrelated' } } }));
    await payments.handleWebhook(payload, '');
    assert.equal((await repo(PaymentTransactionEntity).findOneByOrFail({ sessionId: id })).status, 'pending');
    assert.equal(expirations, 0);
  } finally { payments.stripe = null; }
});

test('Stripe renewal invoices are idempotent; cancellation reaches the provider and preserves paid access', async () => {
  const user = await newUser();
  const id = (await payments.createCheckout(user.id, 'basic', 'monthly')).checkoutUrl.split('/').at(-1);
  const start = Math.floor(Date.now() / 1000);
  const external = { id: `sub_${randomUUID()}`, status: 'active', metadata: { sessionId: id }, cancel_at_period_end: false,
    items: { data: [{ current_period_start: start, current_period_end: start + 3600 }] } };
  const remoteCalls = [];
  payments.stripe = { subscriptions: { retrieve: async () => external,
    update: async (id, body) => { remoteCalls.push({ id, body }); return external; } }, webhooks: { constructEvent: payload => JSON.parse(payload) } };
  try {
    await payments.complete(id, undefined, external);
    const invoice = { id: `in_${randomUUID()}`, parent: { subscription_details: { subscription: external.id } },
      billing_reason: 'subscription_cycle', amount_paid: 499, currency: 'usd',
      lines: { data: [{ parent: { type: 'subscription_item_details' }, period: { end: start + 7200 } }] } };
    const payload = Buffer.from(JSON.stringify({ type: 'invoice.paid', data: { object: invoice } }));
    await Promise.all([payments.handleWebhook(payload, ''), payments.handleWebhook(payload, '')]);
    assert.equal(await repo(PaymentTransactionEntity).countBy({ sessionId: `invoice:${invoice.id}` }), 1);
    const sub = await repo(SubscriptionEntity).findOneByOrFail({ stripeSubscriptionId: external.id });
    assert.equal(+sub.endsAt, (start + 7200) * 1000);
    await payments.cancelSubscription(user.id);
    assert.deepEqual(remoteCalls, [{ id: external.id, body: { cancel_at_period_end: true } }]);
    assert.equal((await users.findWithSubscription(user.id)).hasActiveSubscription, true);
  } finally { payments.stripe = null; }
});

test('enabled Stripe never falls back to mock mode on missing secrets', () => {
  assert.throws(() => new PaymentsService({ get: () => ({ enabled: true, secretKey: '' }) }, mail, {}, {}, {}), /required/);
});

test('calendar billing clamps end-of-month and leap-day subscriptions', () => {
  assert.equal(billingEnd(new Date('2026-01-31T12:00:00Z'), 'monthly').toISOString(), '2026-02-28T12:00:00.000Z');
  assert.equal(billingEnd(new Date('2024-02-29T12:00:00Z'), 'yearly').toISOString(), '2025-02-28T12:00:00.000Z');
});

test('server password validation follows FR-2 and rejects bcrypt truncation', async () => {
  class Dto {} IsPassword()(Dto.prototype, 'password');
  for (const [password, valid] of [['abcdefgh', true], ['пароль123', true], ['short', false], ['\u{10400}'.repeat(20), false]]) {
    assert.equal((await validate(Object.assign(new Dto(), { password }))).length === 0, valid);
  }
});

test('remote video rejects internal, reserved, mapped and metadata addresses before downloading', async () => {
  for (const ip of ['127.0.0.1', '10.0.0.2', '169.254.169.254', '::1', '::ffff:127.0.0.1', 'fc00::1', '192.0.2.1']) assert.equal(isPublicAddress(ip), false, ip);
  for (const ip of ['8.8.8.8', '2606:4700:4700::1111']) assert.equal(isPublicAddress(ip), true, ip);
  await mkdir('.tmp', { recursive: true });
  await assert.rejects(downloadRemoteSource('http://127.0.0.1/source.mp4', join('.tmp', `${randomUUID()}.mp4`)), /public/);
});

test('upload validation checks poster bytes and video codecs, not only MIME names', async () => {
  await mkdir('.tmp', { recursive: true });
  const path = join('.tmp', `${randomUUID()}.png`);
  await writeFile(path, '<html>fake image</html>');
  await assert.rejects(validatePoster({ path, originalname: 'poster.png', size: 23 }), /Image must/);
  await assert.rejects(stat(path), { code: 'ENOENT' });
  await writeFile(path, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  try { await validatePoster({ path, originalname: 'poster.png', size: 8 }); }
  finally { await rm(path, { force: true }); }
  validateUploadedVideo({ format: 'mov,mp4,m4a,3gp,3g2,mj2', codec: 'h264', audio: { codec: 'aac' } }, 'video.mp4');
  assert.throws(() => validateUploadedVideo({ format: 'mov,mp4', codec: 'mpeg4' }, 'video.mp4'), /Upload MP4/);
  assert.throws(() => validateUploadedVideo({ format: 'avi', codec: 'h264' }, 'video.avi'), /Upload MP4/);
});


// FR-25, FR-37/39, FR-44 and strict metadata validation on real PostgreSQL.
test('movie references survive dictionary renames and reject deletion while used', async () => {
  const country = await media.createCountry('Country-' + randomUUID());
  const director = await media.createDirector('Director-' + randomUUID());
  const genre = await media.createGenre('Genre-' + randomUUID());
  const actor = await media.createActor('Actor-' + randomUUID());
  const movie = await media.createMovie({ title: randomUUID(), year: '2026', countryId: String(country.id), directorId: director.id, genreIds: JSON.stringify([genre.id]), actorIds: [actor.id] });
  try {
    assert.equal(movie.countryId, country.id); assert.equal(movie.directorId, director.id);
    assert.deepEqual(movie.genres.map(g => g.id), [genre.id]); assert.deepEqual(movie.actors.map(a => a.id), [actor.id]);
    await media.updateCountry(country.id, 'Renamed-' + country.name);
    await media.updateDirector(director.id, 'Renamed-' + director.name);
    const renamed = await media.getMovie(movie.id);
    assert.equal(renamed.country, 'Renamed-' + country.name); assert.equal(renamed.director, 'Renamed-' + director.name);
    const filtered = await media.listMovies({ country: renamed.country, page: 1, limit: 20 });
    assert.equal(filtered.items.find(m => m.id === movie.id).director, renamed.director);
    for (const [remove, id] of [[media.deleteCountry, country.id], [media.deleteDirector, director.id], [media.deleteGenre, genre.id], [media.deleteActor, actor.id]]) {
      await assert.rejects(remove.call(media, id), error => error.getStatus() === 409);
    }
    await media.updateMovie(movie.id, { countryId: '', directorId: '', genreIds: '[]', actorIds: '' });
    const cleared = await media.getMovie(movie.id);
    assert.equal(cleared.countryId, null); assert.equal(cleared.directorId, null); assert.deepEqual(cleared.genres, []);
  } finally {
    await media.removeMovie(movie.id);
    await media.deleteCountry(country.id); await media.deleteDirector(director.id); await media.deleteGenre(genre.id); await media.deleteActor(actor.id);
  }
});

test('multi-genre ANY filters combine with year/country and preserve all genre metadata and pagination', async () => {
  const a = await media.createGenre('GenreA-' + randomUUID()); const b = await media.createGenre('GenreB-' + randomUUID());
  const country = await media.createCountry('FilterCountry-' + randomUUID());
  const make = (year, genreIds) => media.createMovie({ title: randomUUID(), year, genreIds, countryId: country.id });
  const movies = [await make(2026, [a.id, b.id]), await make(2026, [b.id]), await make(2020, [a.id])];
  try {
    const filters = { genreIds: [a.id, b.id], yearFrom: '2025', country: country.name, page: 1, limit: 1 };
    const first = await media.listMovies(filters); const second = await media.listMovies({ ...filters, page: 2 });
    assert.equal(first.total, 2); assert.notEqual(first.items[0].id, second.items[0].id);
    const all = [...first.items, ...second.items];
    assert.deepEqual(all.find(m => m.id === movies[0].id).genres.map(g => g.id).sort(), [a.id, b.id].sort());
    const legacy = await media.listMovies({ genre: a.name, page: 1, limit: 20 });
    assert.equal(legacy.total, 2); assert.equal(legacy.items.find(m => m.id === movies[0].id).genres.length, 2);
  } finally {
    for (const m of movies) await media.removeMovie(m.id);
    await media.deleteGenre(a.id); await media.deleteGenre(b.id); await media.deleteCountry(country.id);
  }
});

test('invalid metadata and unknown IDs fail before any create or partial update', async () => {
  const movie = await media.createMovie({ title: randomUUID(), year: 2026 });
  try {
    for (const patch of [{ year: '2026oops' }, { year: 1800 }, { runtimeMinutes: 0 }, { ageRating: 'R' }, { genreIds: '[1,bad]' }, { actorIds: [2147483647] }, { countryId: 2147483647 }, { directorId: 2147483647 }, { trailerUrl: 'javascript:alert(1)' }, { posterUrl: 'file:///x' }, { surprise: 'unknown' }]) {
      await assert.rejects(media.updateMovie(movie.id, { ...patch, title: 'Must not persist' }), error => error.getStatus() === 400);
      assert.equal((await media.getMovie(movie.id)).title, movie.title);
    }
    const count = await repo(MovieEntity).count();
    await assert.rejects(media.createMovie({ title: 'Invalid new movie', year: 2026, genreIds: '[2147483647]' }), error => error.getStatus() === 400);
    assert.equal(await repo(MovieEntity).count(), count);
    await media.updateMovie(movie.id, { runtimeMinutes: 90, trailerUrl: 'https://example.com/trailer.mp4', originalTitle: 'Original', description: 'Description', keywords: 'one,two' });
    await media.updateMovie(movie.id, { runtimeMinutes: '', trailerUrl: '', originalTitle: '', description: '', keywords: '' });
    const cleared = await media.getMovie(movie.id);
    assert.equal(cleared.runtimeMinutes, null); assert.equal(cleared.trailerUrl, null); assert.equal(cleared.originalTitle, ''); assert.deepEqual(cleared.keywords, []);
    await assert.rejects(media.createGenre('  '), error => error.getStatus() === 400);
    const g = await media.createGenre('Unique-' + randomUUID());
    try { await assert.rejects(media.createGenre(g.name), error => error.getStatus() === 409); }
    finally { await media.deleteGenre(g.id); }
  } finally { await media.removeMovie(movie.id); }
});

test('period analytics deduplicate playback retries, isolate old events and weight the latest ratings correctly', async () => {
  const { AdminService } = require('../dist/modules/admin/admin.service.js');
  const admin = new AdminService(users, repo(MovieEntity), repo(SubscriptionEntity), repo(PaymentTransactionEntity));
  const viewers = [await newUser(), await newUser(), await newUser()];
  const g = await media.createGenre('Analytics-' + randomUUID());
  const movie = await media.createMovie({ title: randomUUID(), year: 2026, genreIds: [g.id] });
  try {
    await repo(MovieEntity).update(movie.id, { viewCount: 1000 });
    await Promise.all(Array.from({ length: 8 }, () => media.recordPlayback(movie.id, viewers[0].id, 'same-session-12345678')));
    await media.recordPlayback(movie.id, viewers[0].id, 'older-session-12345678');
    await db.query("UPDATE playback_events SET created_at = now() - interval '45 days' WHERE movie_id = $1 AND playback_id LIKE 'older%'", [movie.id]);
    assert.equal((await media.getMovie(movie.id)).viewCount, 1002);
    await media.setRating(movie.id, viewers[0].id, 4); await media.setRating(movie.id, viewers[0].id, 9);
    await media.setRating(movie.id, viewers[1].id, 3);
    await db.query("UPDATE rating_events SET created_at = now() - interval '45 days' WHERE movie_id = $1 AND user_id = $2", [movie.id, viewers[1].id]);
    await media.setRating(movie.id, viewers[2].id, 7);
    let report = await admin.analytics(30);
    let top = report.topMovies.find(m => m.id === movie.id);
    assert.equal(top.viewCount, 1); assert.equal(top.averageRating, 8);
    assert.equal(report.genrePopularity.find(row => row.genre === g.name).views, 1);
    assert.equal(report.genrePopularity.find(row => row.genre === g.name).averageRating, 8);
    report = await admin.analytics(90);
    assert.equal(report.topMovies.find(m => m.id === movie.id).viewCount, 2);
    assert.equal(report.topMovies.find(m => m.id === movie.id).averageRating, 6.3);
    await media.deleteRating(movie.id, viewers[0].id);
    report = await admin.analytics(30);
    assert.equal(report.topMovies.find(m => m.id === movie.id).averageRating, 7);
    assert.equal(report.genrePopularity.find(row => row.genre === g.name).averageRating, 7);
    await assert.rejects(media.recordPlayback(movie.id, viewers[0].id, 'bad id'), error => error.getStatus() === 400);
  } finally {
    await media.removeMovie(movie.id); await media.deleteGenre(g.id);
    for (const user of viewers) await removeUser(user.id);
  }
});

test('HTTP metadata validation, multipart relations and playback guards work through Nest', async () => {
  const { NestFactory } = require('@nestjs/core');
  const { ValidationPipe } = require('@nestjs/common');
  const { JwtService } = require('@nestjs/jwt');
  const { AppModule } = require('../dist/app.module.js');
  const { AllExceptionsFilter } = require('../dist/common/filters/all-exceptions.filter.js');
  const { VIDEOS_DIR } = require('../dist/modules/media/media.constants.js');
  const app = await NestFactory.create(AppModule, { logger: false });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  app.useGlobalFilters(new AllExceptionsFilter());
  const administrator = await repo(UserEntity).save({ email: randomUUID() + '@example.com', name: 'HTTP admin', role: 'admin' });
  const viewer = await newUser();
  const tokenFor = user => app.get(JwtService).sign({ sub: user.id, email: user.email, tv: 0 });
  const headers = { Authorization: 'Bearer ' + tokenFor(administrator) };
  const viewerHeaders = { Authorization: 'Bearer ' + tokenFor(viewer) };
  let movie, genre;
  const videoFilename = 'requirements-' + randomUUID() + '.mp4';
  try {
    await app.listen(0, '127.0.0.1');
    const base = 'http://127.0.0.1:' + app.getHttpServer().address().port + '/api';
    const request = (path, options = {}) => fetch(base + path, { ...options, headers: { ...headers, ...options.headers } });
    const checkout = (await payments.createCheckout(viewer.id, 'basic', 'monthly')).checkoutUrl.split('/').at(-1);
    const cancelPath = '/payments/cancel/' + checkout;
    assert.equal((await fetch(base + cancelPath, { method: 'POST' })).status, 401);
    assert.equal((await request(cancelPath, { method: 'POST' })).status, 404, 'Another user cannot cancel the order');
    const cancelled = await request(cancelPath, { method: 'POST', headers: viewerHeaders });
    assert.equal(cancelled.status, 200);
    const order = await cancelled.json();
    assert.equal(order.status, 'cancelled'); assert.equal(order.cancellationReason, 'user_cancelled'); assert.equal(order.canRetry, true);
    assert.equal((await request('/payments/retry/' + checkout, { method: 'POST', headers: viewerHeaders })).status, 200);
    assert.equal((await (await request(cancelPath, { method: 'POST', headers: viewerHeaders })).json()).canRetry, false);
    const headHeaders = { Authorization: 'Bearer ' + tokenFor(testHead), 'Content-Type': 'application/json' };
    assert.equal((await request('/users/' + viewer.id + '/role', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{"role":"admin"}' })).status, 403);
    assert.equal((await request('/users/' + administrator.id + '/block', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{"isBlocked":true}' })).status, 403);
    assert.equal((await request('/users/' + administrator.id, { method: 'DELETE' })).status, 403);
    for (const path of ['/users', '/admin/analytics', '/admin/media']) assert.equal((await request(path, { headers: headHeaders })).status, 200, path);
    assert.equal((await request('/users/' + viewer.id + '/role', { method: 'PATCH', headers: headHeaders, body: '{"role":"invalid"}' })).status, 400);
    assert.equal((await request('/users/' + viewer.id + '/role', { method: 'PATCH', headers: headHeaders, body: '{"role":"admin"}' })).status, 200);
    assert.equal((await request('/users', { headers: viewerHeaders })).status, 200, 'Existing JWT reflects promotion from the database');
    await users.setRole(viewer.id, 'viewer', testHead.id);
    assert.equal((await request('/users', { headers: viewerHeaders })).status, 403, 'Existing JWT reflects demotion from the database');
    assert.equal((await request('/media/genres', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '   ' }) })).status, 400);
    genre = await media.createGenre('HTTP-' + randomUUID());
    const form = new FormData(); form.set('title', 'HTTP-' + randomUUID()); form.set('year', '2026'); form.set('genreIds', JSON.stringify([genre.id]));
    const image = await require('sharp')({ create: { width: 2, height: 3, channels: 3, background: '#000' } }).png().toBuffer();
    form.set('file', new Blob([image], { type: 'image/png' }), 'poster.png');
    const created = await request('/media', { method: 'POST', body: form });
    assert.equal(created.status, 201, await created.clone().text()); movie = await created.json();
    assert.deepEqual(movie.genres.map(g => g.id), [genre.id]);
    const poster = await request(movie.posterUrl.replace('/api', ''));
    assert.equal(poster.status, 200); assert.equal(poster.headers.get('content-type'), 'image/webp');
    for (let i = 0; i < 2; i++) {
      const metadata = new FormData();
      metadata.set('posterUrl', movie.posterUrl);
      metadata.set('genreIds', JSON.stringify([genre.id]));
      metadata.set('keywords', 'cinema, drama');
      const saved = await request('/media/' + movie.id, { method: 'PATCH', body: metadata });
      assert.equal(saved.status, 200, await saved.clone().text());
      assert.equal((await saved.json()).posterUrl, movie.posterUrl);
      assert.equal((await request(movie.posterUrl.replace('/api', ''))).status, 200);
    }
    const invalid = new FormData(); invalid.set('title', 'Must not change'); invalid.set('actorIds', '[2147483647]');
    invalid.set('file', new Blob([image], { type: 'image/png' }), 'poster.png');
    assert.equal((await request('/media/' + movie.id, { method: 'PATCH', body: invalid })).status, 400);
    assert.equal((await media.getMovie(movie.id)).title, movie.title);
    assert.equal((await request('/media?genreIds=' + genre.id)).status, 200);
    assert.equal((await request('/media?genreIds=12bad')).status, 400);
    assert.equal((await request('/media/genres/' + genre.id, { method: 'DELETE' })).status, 409);
    const path = '/media/' + movie.id + '/playback';
    const body = JSON.stringify({ playbackId: 'http-session-123456789' });
    const jsonHeaders = { ...viewerHeaders, 'Content-Type': 'application/json' };
    assert.equal((await fetch(base + path, { method: 'POST', body, headers: { 'Content-Type': 'application/json' } })).status, 401);
    assert.equal((await request(path, { method: 'POST', body, headers: jsonHeaders })).status, 403);
    await repo(SubscriptionEntity).save({ userId: viewer.id, planId: (await repo(SubscriptionPlanEntity).findOneByOrFail({ tier: 'basic' })).id, period: 'monthly', status: 'active', startsAt: new Date(Date.now() - 60000), endsAt: new Date(Date.now() + 86400000) });
    await mkdir(VIDEOS_DIR, { recursive: true }); await writeFile(join(VIDEOS_DIR, videoFilename), Buffer.alloc(100, 1));
    await repo(MovieEntity).update(movie.id, { video480: videoFilename });
    const stream = '/media/' + movie.id + '/stream?quality=480p&deviceId=requirements-device';
    for (let i = 0; i < 2; i++) {
      const range = await request(stream, { headers: { ...viewerHeaders, Range: 'bytes=0-9' } });
      assert.equal(range.status, 206); assert.equal((await range.arrayBuffer()).byteLength, 10);
    }
    assert.equal((await request(stream, { method: 'HEAD', headers: viewerHeaders })).status, 200);
    assert.equal((await media.getMovie(movie.id)).viewCount, 0, 'Preloading and repeated Range requests must not count views');
    for (let i = 0; i < 2; i++) assert.equal((await request(path, { method: 'POST', body, headers: jsonHeaders })).status, 201);
    assert.equal((await media.getMovie(movie.id)).viewCount, 1);
  } finally {
    await app.close();
    if (movie) await media.removeMovie(movie.id);
    if (genre) await media.deleteGenre(genre.id);
    await removeUser(viewer.id);
    await repo(UserEntity).update(administrator.id, { role: 'viewer' });
    await removeUser(administrator.id);
    await rm(join(VIDEOS_DIR, videoFilename), { force: true });
  }
});


test('Google IDs are authoritative; existing accounts require explicit linking and a current session', async () => {
  const existing = await newUser();
  const profile = { googleId: 'google-' + randomUUID(), email: existing.email, name: 'Google viewer', emailVerified: true };
  await assert.rejects(auth.loginWithGoogle(profile), err => err.getResponse().code === 'GOOGLE_LINK_REQUIRED');
  await assert.rejects(auth.loginWithGoogle({ ...profile, emailVerified: false }), err => err.getStatus() === 403);
  const linked = JSON.parse(await auth.loginWithGoogle(profile, existing.id, 0));
  assert.equal(linked.sub, existing.id);
  assert.equal((await auth.me(existing.id)).googleLinked, true);
  // Email changes at Google cannot move the identity to another local account.
  assert.equal(JSON.parse(await auth.loginWithGoogle({ ...profile, email: randomUUID() + '@example.com' })).sub, existing.id);
  const other = await newUser();
  await assert.rejects(auth.loginWithGoogle(profile, other.id, 0), err => err.getResponse().code === 'GOOGLE_ACCOUNT_CONFLICT');
  await auth.logout(existing.id);
  await assert.rejects(auth.loginWithGoogle(profile, existing.id, 0), err => err.getStatus() === 403);
  await repo(UserEntity).update(existing.id, { isBlocked: true });
  await assert.rejects(auth.loginWithGoogle(profile), err => err.getStatus() === 403);
  await removeUser(existing.id); await removeUser(other.id);
});

test('Google registration is unique under concurrent callbacks and creates one local account', async () => {
  const profile = { googleId: 'google-' + randomUUID(), email: randomUUID() + '@example.com', name: 'New Google viewer', emailVerified: true };
  const tokens = await Promise.all([auth.loginWithGoogle(profile), auth.loginWithGoogle(profile)]);
  assert.equal(JSON.parse(tokens[0]).sub, JSON.parse(tokens[1]).sub);
  const [user] = await repo(UserEntity).findBy({ googleId: profile.googleId });
  assert.equal(await repo(UserEntity).countBy({ googleId: profile.googleId }), 1);
  assert.equal(user.passwordHash, null);
  await removeUser(user.id);
});

test('Google OAuth state and exchange codes are short-lived, browser-bound and single-use', async () => {
  const { GoogleFlowService, safeReturnTo } = require('../dist/modules/auth/google-flow.service.js');
  const { GoogleCallbackGuard } = require('../dist/modules/auth/google-callback.guard.js');
  const service = new GoogleFlowService(db, { get: key => key === 'google' ? { clientId: 'test-client', clientSecret: 'test-secret', callbackUrl: 'https://absolutecine.duckdns.org/api/auth/google/callback' } : 'https://absolutecine.duckdns.org' });
  let cookie, options;
  const response = { cookie: (name, value, opts) => { cookie = name + '=' + value; options = opts; }, setHeader() {}, clearCookie() {} };
  const url = new URL(await service.begin(response, '/movie/17?quality=720p'));
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://absolutecine.duckdns.org/api/auth/google/callback');
  assert.equal(options.httpOnly, true); assert.equal(options.secure, true); assert.equal(options.sameSite, 'lax');
  const req = { query: { state: url.searchParams.get('state') }, headers: { cookie } };
  await assert.rejects(service.consume({ ...req, headers: { cookie: 'ac_google_flow=' + 'a'.repeat(64) } }));
  const attempts = await Promise.allSettled([service.consume(req), service.consume(req)]);
  assert.equal(attempts.filter(a => a.status === 'fulfilled').length, 1);
  const flow = attempts.find(a => a.status === 'fulfilled').value;
  const landing = new URL(await service.finish(flow, 'application-jwt'));
  assert.equal(landing.searchParams.has('token'), false); assert.equal(landing.hash.includes('application-jwt'), false);
  const code = new URLSearchParams(landing.hash.slice(1)).get('code');
  await assert.rejects(service.finish(flow, 'another-jwt'));
  await assert.rejects(service.exchange({ headers: {} }, response, code));
  const exchange = await Promise.allSettled([service.exchange(req, response, code), service.exchange(req, response, code)]);
  assert.equal(exchange.filter(a => a.status === 'fulfilled').length, 1);
  assert.deepEqual(exchange.find(a => a.status === 'fulfilled').value, { accessToken: 'application-jwt', returnTo: '/movie/17?quality=720p' });
  const expiredUrl = new URL(await service.begin(response, '/'));
  await db.query("UPDATE google_oauth_flows SET expires_at = now() - interval '1 second' WHERE code_hash IS NULL");
  await assert.rejects(service.consume({ query: { state: expiredUrl.searchParams.get('state') }, headers: { cookie } }));
  for (const target of ['https://evil.example', '//evil.example', '/\\evil.example', '/auth/oauth-success', '/login']) assert.equal(safeReturnTo(target), '/');
  const cancelUrl = new URL(await service.begin(response, '/'));
  let redirected;
  const cancelRequest = { query: { state: cancelUrl.searchParams.get('state'), error: 'access_denied' }, headers: { cookie } };
  const context = { switchToHttp: () => ({ getRequest: () => cancelRequest, getResponse: () => ({ setHeader() {}, redirect: url => { redirected = url; } }) }) };
  assert.equal(await new GoogleCallbackGuard(service).canActivate(context), false);
  assert.equal(new URL(redirected).searchParams.get('error'), 'cancelled');
});

test('movie visibility protects every public route and preserves data when republished', async () => {
  const { NestFactory } = require('@nestjs/core');
  const { ValidationPipe } = require('@nestjs/common');
  const { JwtService } = require('@nestjs/jwt');
  const { AppModule } = require('../dist/app.module.js');
  const { AllExceptionsFilter } = require('../dist/common/filters/all-exceptions.filter.js');
  const { VIDEOS_DIR } = require('../dist/modules/media/media.constants.js');
  const { UploadsService } = require('../dist/modules/media/uploads.service.js');
  const app = await NestFactory.create(AppModule, { logger: false });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  app.useGlobalFilters(new AllExceptionsFilter());
  const viewer = await newUser();
  const recommendationViewer = await newUser();
  const administrator = await newUser();
  await repo(UserEntity).update(administrator.id, { role: 'admin' });
  const tokenFor = user => app.get(JwtService).sign({ sub: user.id, email: user.email, tv: 0 });
  const viewerToken = tokenFor(viewer);
  const viewerHeaders = { Authorization: 'Bearer ' + viewerToken };
  const adminHeaders = { Authorization: 'Bearer ' + tokenFor(administrator) };
  const recommendationHeaders = { Authorization: 'Bearer ' + tokenFor(recommendationViewer) };
  const prefix = 'Visibility-' + randomUUID();
  const videoFilename = prefix + '.mp4';
  let movie, seed, genre, uploadId;
  try {
    genre = await media.createGenre(prefix);
    movie = await media.createMovie({ title: prefix + '-target', year: 2026, genreIds: [genre.id] });
    seed = await media.createMovie({ title: prefix + '-seed', year: 2026, genreIds: [genre.id] });
    assert.equal(movie.isHidden, false, 'New movies remain published by default');
    await mkdir(VIDEOS_DIR, { recursive: true });
    await writeFile(join(VIDEOS_DIR, videoFilename), Buffer.alloc(100, 1));
    await repo(MovieEntity).update(movie.id, { video480: videoFilename, viewCount: 1000000 });
    await media.toggleFavorite(movie.id, viewer.id);
    await media.setRating(movie.id, viewer.id, 8);
    await media.saveProgress(movie.id, viewer.id, 45, 120);
    await media.setRating(seed.id, recommendationViewer.id, 9);
    await repo(SubscriptionEntity).save({ userId: viewer.id, planId: (await repo(SubscriptionPlanEntity).findOneByOrFail({ tier: 'basic' })).id, period: 'monthly', status: 'active', startsAt: new Date(Date.now() - 60000), endsAt: new Date(Date.now() + 86400000) });
    await app.listen(0, '127.0.0.1');
    const base = 'http://127.0.0.1:' + app.getHttpServer().address().port + '/api';
    const request = (path, options = {}) => fetch(base + path, options);
    const json = async (path, options = {}, status = 200) => {
      const response = await request(path, options);
      assert.equal(response.status, status, path + ': ' + await response.clone().text());
      return response.json();
    };
    const setVisibility = isHidden => json('/admin/media/' + movie.id + '/visibility', {
      method: 'PATCH', headers: { ...adminHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ isHidden }),
    });
    const hasMovie = rows => rows.some(row => row.id === movie.id);
    assert.equal(hasMovie(await json('/recommendations')), true, 'Popular fallback initially includes the movie');
    const personalized = await json('/recommendations', { headers: recommendationHeaders });
    assert.equal(hasMovie(personalized), true);
    assert.equal(personalized.some(row => row.id === seed.id), false, 'Personalized SQL excludes its profile signal');
    assert.equal(hasMovie(await json('/media/' + seed.id + '/similar')), true);

    for (const headers of [{}, viewerHeaders]) {
      const status = headers.Authorization ? 403 : 401;
      assert.equal((await request('/admin/media', { headers })).status, status);
      assert.equal((await request('/admin/media/' + movie.id, { headers })).status, status);
      assert.equal((await request('/admin/media/' + movie.id + '/visibility', { method: 'PATCH', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{"isHidden":true}' })).status, status);
    }
    for (const body of [{}, { isHidden: 'false' }, { isHidden: null }, { isHidden: 1 }]) {
      assert.equal((await request('/admin/media/' + movie.id + '/visibility', { method: 'PATCH', headers: { ...adminHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).status, 400);
    }
    assert.equal((await media.getMovie(movie.id)).isHidden, false);
    assert.equal((await setVisibility(true)).isHidden, true);
    assert.equal((await setVisibility(true)).isHidden, true, 'Repeating a hide request is idempotent');

    const all = await json('/admin/media?search=' + prefix, { headers: adminHeaders });
    assert.equal(all.total, 2);
    assert.equal((await json('/admin/media?search=' + prefix + '&visibility=hidden', { headers: adminHeaders })).total, 1);
    assert.equal((await json('/admin/media?search=' + prefix + '&visibility=published', { headers: adminHeaders })).total, 1);
    assert.equal((await request('/admin/media?visibility=invalid', { headers: adminHeaders })).status, 400);
    assert.equal((await json('/admin/media/' + movie.id, { headers: adminHeaders })).isHidden, true);
    for (const headers of [{}, viewerHeaders, adminHeaders]) {
      for (const suffix of ['', '/similar']) {
        assert.equal((await request('/media/' + movie.id + suffix, { headers })).status, 404);
      }
      const catalog = await json('/media?search=' + prefix + '&limit=1&visibility=all&includeHidden=true', { headers });
      assert.equal(catalog.total, 1, 'Visibility filtering happens before pagination and ignores public bypass parameters');
      assert.equal(hasMovie(catalog.items), false);
    }
    assert.equal(hasMovie(await json('/media/' + seed.id + '/similar')), false);
    for (const headers of [{}, recommendationHeaders]) {
      assert.equal(hasMovie(await json('/recommendations', { headers })), false);
    }
    assert.equal(hasMovie(await json('/media/favorites', { headers: viewerHeaders })), false);
    assert.equal((await json('/media/progress', { headers: viewerHeaders })).some(row => row.movieId === movie.id), false);
    const streamToken = (await json('/auth/stream-token', { method: 'POST', headers: viewerHeaders })).token;
    for (const method of ['GET', 'HEAD']) {
      assert.equal((await request('/media/' + movie.id + '/stream?quality=480p&deviceId=visibility-device', { method, headers: { ...viewerHeaders, Range: 'bytes=0-9' } })).status, 404);
      assert.equal((await request('/media/' + movie.id + '/stream?quality=480p&deviceId=visibility-device&token=' + streamToken, { method })).status, 404);
    }
    for (const [suffix, method, body] of [
      ['/favorites', 'POST', {}], ['/rating', 'PUT', { value: 10 }], ['/rating', 'DELETE', {}],
      ['/progress', 'PUT', { positionSeconds: 90, durationSeconds: 120 }], ['/playback', 'POST', { playbackId: 'hidden-movie-playback-123' }],
    ]) {
      assert.equal((await request('/media/' + movie.id + suffix, { method, headers: { ...viewerHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).status, 404, suffix);
    }
    const edited = await json('/media/' + movie.id, { method: 'PATCH', headers: { ...adminHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: prefix + '-edited' }) });
    assert.equal(edited.isHidden, true, 'Editing a hidden movie does not publish it');
    await json('/media/' + movie.id + '/transcode', { headers: adminHeaders });
    const hash = createHash('sha256').update('x').digest('hex');
    const upload = await json('/media/uploads/' + movie.id, { method: 'POST', headers: { ...adminHeaders, 'Content-Type': 'application/json', 'Tus-Resumable': '1.0.0' }, body: JSON.stringify({ filename: 'hidden.mp4', size: 1, sha256: hash, chunks: [hash] }) }, 201);
    uploadId = upload.id;
    assert.equal(upload.movieId, movie.id, 'Administrators can still upload video to a hidden movie');
    assert.equal((await request('/media/uploads/' + uploadId, { method: 'DELETE', headers: adminHeaders })).status, 204);
    uploadId = undefined;

    assert.equal((await setVisibility(false)).isHidden, false);
    assert.equal((await setVisibility(false)).isHidden, false);
    const restored = await json('/media/' + movie.id, { headers: viewerHeaders });
    assert.equal(restored.title, prefix + '-edited');
    assert.equal(restored.isFavorite, true);
    assert.equal(restored.userRating, 8);
    assert.equal(restored.viewCount, 1000000);
    assert.equal(hasMovie(await json('/media/favorites', { headers: viewerHeaders })), true);
    assert.equal((await json('/media/progress', { headers: viewerHeaders })).find(row => row.movieId === movie.id).positionSeconds, 45);
    assert.equal(hasMovie(await json('/recommendations')), true);
    assert.equal(hasMovie(await json('/recommendations', { headers: recommendationHeaders })), true);
    for (const method of ['GET', 'HEAD']) {
      const response = await request('/media/' + movie.id + '/stream?quality=480p&deviceId=visibility-device', { method, headers: { ...viewerHeaders, ...(method === 'GET' ? { Range: 'bytes=0-9' } : {}) } });
      assert.equal(response.status, method === 'GET' ? 206 : 200);
      await response.arrayBuffer();
    }
    // #5: URLs carry a short-lived stream-scoped token, never the session JWT.
    const streamPath = '/media/' + movie.id + '/stream?quality=480p&deviceId=visibility-device';
    const viaStream = await request(streamPath + '&token=' + streamToken, { headers: { Range: 'bytes=0-9' } });
    assert.equal(viaStream.status, 206); await viaStream.arrayBuffer();
    assert.equal((await request(streamPath + '&token=' + viewerToken, { headers: { Range: 'bytes=0-9' } })).status, 401, 'Full JWT in the URL is rejected');
    assert.equal((await request('/auth/me?token=' + viewerToken)).status, 401);
    assert.equal((await request('/auth/me?token=' + streamToken)).status, 401, 'Stream token works only on playback routes');
    assert.equal((await request('/auth/me', { headers: { Authorization: 'Bearer ' + streamToken } })).status, 401);
    assert.equal((await request('/auth/me', { headers: viewerHeaders })).status, 200);
    assert.equal((await request('/devices/end?deviceId=visibility-device&token=' + streamToken, { method: 'POST' })).status !== 401, true);
    assert.equal((await request('/devices/end?deviceId=visibility-device&token=' + viewerToken, { method: 'POST' })).status, 401);
    const claims = JSON.parse(Buffer.from(streamToken.split('.')[1], 'base64url'));
    assert.equal(claims.scp, 'stream'); assert.ok(claims.exp - claims.iat <= 6 * 3600);
    await auth.logout(viewer.id);
    assert.equal((await request(streamPath + '&token=' + streamToken, { headers: { Range: 'bytes=0-9' } })).status, 401, 'Logout revokes stream tokens');
    // #8: progress input is validated; a position past the end is clamped.
    const progress = (positionSeconds, durationSeconds, h = adminHeaders) => request('/media/' + movie.id + '/progress', { method: 'PUT', headers: { ...h, 'Content-Type': 'application/json' }, body: JSON.stringify({ positionSeconds, durationSeconds }) });
    for (const [p, d] of [[-50, 100], [10, -1], [1e308, 1e308], ['abc', 100], [null, 100], [10, 90000]]) assert.equal((await progress(p, d)).status, 400, JSON.stringify([p, d]));
    assert.equal((await progress(500, 120)).status, 200);
    const stored = await repo(WatchProgressEntity).findOneBy({ userId: administrator.id, movieId: movie.id });
    assert.equal(stored.positionSeconds, 120); assert.equal(stored.durationSeconds, 120);
    // #9: first saves racing each other must all succeed (upsert).
    await Promise.all(Array.from({ length: 8 }, (_, i) => media.saveProgress(movie.id, recommendationViewer.id, i, 100)));
    assert.equal(await repo(WatchProgressEntity).countBy({ userId: recommendationViewer.id, movieId: movie.id }), 1);
    // #7: display names are trimmed and bounded on every write path.
    const patchMe = name => request('/users/me', { method: 'PATCH', headers: { ...adminHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
    for (const bad of ['', '   ', 'a', 'x'.repeat(101), 5000 .toString().repeat(1000)]) assert.equal((await patchMe(bad)).status, 400, JSON.stringify(bad).slice(0, 20));
    const renamed = await patchMe('  Ann  '); assert.equal(renamed.status, 200); assert.equal((await renamed.json()).name, 'Ann');
    const register = name => request('/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: randomUUID() + '@example.com', password: 'Password123!', name }) });
    assert.equal((await register('   ')).status, 400);
    assert.equal((await register('x'.repeat(101))).status, 400);
    // #6: the mailbox flood limit (3 per hour per e-mail) and the per-IP limit return 429 with Retry-After.
    const forgot = email => request('/auth/forgot-password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }) });
    const target = randomUUID() + '@example.com';
    for (let i = 0; i < 3; i++) assert.equal((await forgot(target)).status, 200);
    const limited = await forgot(target);
    assert.equal(limited.status, 429); assert.ok(Number(limited.headers.get('retry-after')) > 0);
    for (let i = 0; i < 6; i++) assert.equal((await forgot(randomUUID() + '@example.com')).status, 200);
    assert.equal((await forgot(randomUUID() + '@example.com')).status, 429, 'IP limit of 10 per hour');
  } finally {
    if (uploadId) await app.get(UploadsService).remove(uploadId, administrator.id).catch(() => {});
    await app.close();
    if (movie) await media.removeMovie(movie.id);
    if (seed) await media.removeMovie(seed.id);
    if (genre) await media.deleteGenre(genre.id);
    await repo(UserEntity).update(administrator.id, { role: 'viewer' });
    for (const user of [viewer, recommendationViewer, administrator]) await removeUser(user.id);
    await rm(join(VIDEOS_DIR, videoFilename), { force: true });
  }
});

test('switching plans refunds the unused part of the paid period once and records it', async () => {
  assert.equal(unusedPortion(120, new Date('2026-01-01T00:00:00Z'), new Date('2027-01-01T00:00:00Z'), new Date('2026-07-02T00:00:00Z')), 60.16);
  assert.equal(unusedPortion(10, new Date('2026-01-01T00:00:00Z'), new Date('2026-02-01T00:00:00Z'), new Date('2026-03-01T00:00:00Z')), 0);
  assert.equal(periodStart(new Date('2026-03-31T00:00:00Z'), 'monthly', null).toISOString().slice(0, 10), '2026-02-28');
  const user = await newUser();
  assert.equal((await payments.switchPreview(user.id, 'basic', 'monthly')).active, false);
  const first = (await payments.createCheckout(user.id, 'basic', 'yearly')).checkoutUrl.split('/').at(-1);
  assert.equal((await payments.complete(first, user.id)).refund, null);
  const preview = await payments.switchPreview(user.id, 'basic', 'monthly');
  assert.equal(preview.active, true); assert.ok(preview.refund.amount > 0);
  const next = (await payments.createCheckout(user.id, 'basic', 'monthly')).checkoutUrl.split('/').at(-1);
  assert.equal((await payments.switchPreview(user.id, 'basic', 'monthly')).active, true); // creating the order refunds nothing yet
  assert.equal(Number((await repo(PaymentTransactionEntity).findOneByOrFail({ sessionId: first })).refundedAmount), 0);
  const result = await payments.complete(next, user.id);
  const paid = await repo(PaymentTransactionEntity).findOneByOrFail({ sessionId: first });
  assert.equal(paid.refundStatus, 'refunded'); assert.equal(paid.refundedBySessionId, next); assert.ok(paid.refundedAt);
  assert.ok(Number(paid.refundedAmount) > 0 && Number(paid.refundedAmount) <= Number(paid.amount));
  assert.equal(result.refund.amount, Number(paid.refundedAmount));
  assert.equal((await users.findWithSubscription(user.id)).activeSubscription.period, 'monthly');
  await payments.complete(next, user.id); // repeated confirmation must not refund twice
  assert.equal(Number((await repo(PaymentTransactionEntity).findOneByOrFail({ sessionId: first })).refundedAmount), Number(paid.refundedAmount));
  assert.equal((await payments.switchPreview(user.id, 'basic', 'yearly')).refund.amount > 0, true);
});

test('Stripe plan switch refunds the old invoice payment once; a provider refusal keeps the new plan active', async () => {
  for (const failing of [false, true]) {
    const user = await newUser();
    const refunds = []; const cancelled = [];
    const subscription = () => {
      const start = Math.floor(Date.now() / 1000);
      return { id: `sub_${randomUUID()}`, status: 'active', metadata: {}, cancel_at_period_end: false,
        items: { data: [{ current_period_start: start, current_period_end: start + 30 * 86400 }] } };
    };
    payments.stripe = {
      checkout: { sessions: { create: async () => ({ id: `cs_${randomUUID()}`, url: 'https://checkout.stripe.test/x' }) } },
      subscriptions: { retrieve: async id => ({ id, status: 'active' }), cancel: async id => { cancelled.push(id); } },
      invoices: { list: async params => ({ data: [{ id: `in_for_${params.subscription}` }] }) },
      invoicePayments: { list: async params => ({ data: [{ payment: { payment_intent: `pi_for_${params.invoice}` } }] }) },
      refunds: { create: async (body, options) => {
        if (failing) throw new Error('refund refused');
        refunds.push({ body, options }); return { id: 're_1' };
      } },
    };
    try {
      const first = subscription();
      const firstOrder = (await payments.createCheckout(user.id, 'basic', 'monthly').then(() => repo(PaymentTransactionEntity).findOneByOrFail({ userId: user.id, status: 'pending' }))).sessionId;
      await payments.complete(firstOrder, undefined, first);
      const secondOrder = (await payments.createCheckout(user.id, 'basic', 'yearly').then(() => repo(PaymentTransactionEntity).findOneByOrFail({ userId: user.id, status: 'pending' }))).sessionId;
      const second = subscription();
      const result = await payments.complete(secondOrder, undefined, second);
      await payments.complete(secondOrder, undefined, second);
      const old = await repo(PaymentTransactionEntity).findOneByOrFail({ sessionId: firstOrder });
      assert.deepEqual(cancelled, [first.id]);
      assert.equal((await users.findWithSubscription(user.id)).activeSubscription.stripeSubscriptionId, second.id);
      if (failing) {
        assert.equal(old.refundStatus, 'failed'); assert.equal(Number(old.refundedAmount), 0); assert.equal(result.refund, null);
      } else {
        assert.equal(refunds.length, 1);
        assert.equal(refunds[0].body.payment_intent, `pi_for_in_for_${first.id}`);
        assert.equal(refunds[0].body.amount, Math.round(Number(old.refundedAmount) * 100));
        assert.ok(refunds[0].body.amount > 0 && refunds[0].body.amount <= Math.round(Number(old.amount) * 100));
        assert.equal(refunds[0].options.idempotencyKey, `refund-tx-${old.id}`);
        assert.equal(old.refundStatus, 'refunded'); assert.equal(old.stripeRefundId, 're_1');
      }
    } finally { payments.stripe = null; }
  }
});

test('deleting a user keeps the payment history, closes open orders and tolerates Stripe failures', async () => {
  // Mock mode: paid history survives without the account; the open order is cancelled.
  const user = await newUser();
  const paidOrder = (await payments.createCheckout(user.id, 'basic', 'monthly')).checkoutUrl.split('/').at(-1);
  await payments.complete(paidOrder, user.id);
  const openOrder = (await payments.createCheckout(user.id, 'basic', 'yearly')).checkoutUrl.split('/').at(-1);
  assert.deepEqual(await users.remove(user.id, testHead.id, em => payments.detachUser(em, user.id)), undefined);
  assert.equal(await repo(UserEntity).countBy({ id: user.id }), 0);
  const kept = await repo(PaymentTransactionEntity).findOneByOrFail({ sessionId: paidOrder });
  assert.equal(kept.status, 'paid'); assert.equal(kept.userId, null); assert.equal(kept.formerUserId, user.id); assert.equal(kept.subscriptionId, null);
  const open = await repo(PaymentTransactionEntity).findOneByOrFail({ sessionId: openOrder });
  assert.equal(open.status, 'cancelled'); assert.equal(open.cancellationReason, 'user_deleted'); assert.equal(open.formerUserId, user.id);
  assert.equal(await repo(SubscriptionEntity).countBy({ userId: user.id }), 0);
  await assert.rejects(payments.complete(openOrder, user.id), /Order not found/);

  // Stripe mode: subscriptions are cancelled; provider errors only produce warnings.
  for (const scenario of ['ok', 'already-canceled', 'missing', 'outage']) {
    const person = await newUser();
    const order = (await (async () => {
      payments.stripe = { checkout: { sessions: { create: async () => ({ id: `cs_${randomUUID()}`, url: 'https://checkout.stripe.test/x' }) } } };
      return payments.createCheckout(person.id, 'basic', 'monthly');
    })()).checkoutUrl;
    const sessionId = (await repo(PaymentTransactionEntity).findOneByOrFail({ userId: person.id, status: 'pending' })).sessionId;
    const start = Math.floor(Date.now() / 1000);
    const external = { id: `sub_${randomUUID()}`, status: 'active', metadata: { sessionId }, cancel_at_period_end: false,
      items: { data: [{ current_period_start: start, current_period_end: start + 30 * 86400 }] } };
    const cancelled = [];
    const stripeError = code => Object.assign(new Error(code), { code });
    payments.stripe = {
      subscriptions: {
        retrieve: async id => {
          if (scenario === 'missing') throw stripeError('resource_missing');
          if (scenario === 'outage') throw stripeError('api_connection_error');
          return { id, status: scenario === 'already-canceled' ? 'canceled' : 'active' };
        },
        cancel: async id => { cancelled.push(id); },
      },
      webhooks: { constructEvent: payload => JSON.parse(payload) },
    };
    try {
      await payments.complete(sessionId, undefined, external);
      const warnings = [];
      await users.remove(person.id, testHead.id, async em => { warnings.push(...await payments.detachUser(em, person.id)); });
      assert.equal(await repo(UserEntity).countBy({ id: person.id }), 0);
      assert.deepEqual(cancelled, scenario === 'ok' ? [external.id] : []);
      assert.deepEqual(warnings, scenario === 'outage' ? ['stripe_cancel_failed'] : []);
      const history = await repo(PaymentTransactionEntity).findOneByOrFail({ sessionId });
      assert.equal(history.status, 'paid'); assert.equal(history.userId, null); assert.equal(history.formerUserId, person.id);
      // A late invoice for the deleted account must be acknowledged, not retried forever.
      const invoice = { id: `in_${randomUUID()}`, parent: { subscription_details: { subscription: external.id } },
        billing_reason: 'subscription_cycle', amount_paid: 499, currency: 'usd', lines: { data: [] } };
      payments.stripe.subscriptions.retrieve = async () => external;
      assert.deepEqual(await payments.handleWebhook(Buffer.from(JSON.stringify({ type: 'invoice.paid', data: { object: invoice } })), ''), { received: true });
      assert.equal(await repo(PaymentTransactionEntity).countBy({ sessionId: `invoice:${invoice.id}` }), 0);
    } finally { payments.stripe = null; }
  }
});

test('user-controlled values are escaped in every HTML email', async () => {
  const { MailService } = require('../dist/modules/mail/mail.service.js');
  const settings = { host: 'localhost', port: 1025, user: '', pass: '', from: 'Test <no-reply@example.com>' };
  const sent = [];
  const service = new MailService({ get: key => key === 'smtp' ? settings : 'http://localhost:5173' });
  service.transporter = { sendMail: async message => { sent.push(message); } };
  const attack = `<img src=x onerror="alert(1)"><a href="http://evil.example">click</a>'\`&`;
  for (const lang of ['en', 'uk']) {
    service.sendWelcome('user@example.com', attack, lang);
    service.sendReceipt('user@example.com', { tier: attack, period: attack, amount: 4.99, currency: 'usd', endsAt: new Date(), refund: { amount: 1, currency: attack } }, lang);
  }
  service.sendPasswordReset('user@example.com', 'javascript:alert(1)');
  service.sendPasswordReset('user@example.com', 'http://localhost:5173/reset-password?token=abc&x="onmouseover="alert(1)');
  assert.equal(sent.length, 6);
  for (const { html } of sent) {
    assert.doesNotMatch(html, /<img src=x/i); assert.doesNotMatch(html, /<a href="http:\/\/evil/i);
    assert.doesNotMatch(html, /onerror="|onmouseover="|href="javascript:/i);
  }
  assert.match(sent[0].html, /Welcome, &lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.match(sent[4].html, /href="#"/);
  assert.match(sent[5].html, /href="http:\/\/localhost:5173\/reset-password\?token=abc&amp;x=%22onmouseover/);
  // Legitimate markup of the templates stays intact.
  assert.match(sent[1].html, /<b>&lt;img/);
});


test('similar movies keep their full genre list; login does not reveal whether an account exists', async () => {
  const prefix = 'Similar-' + randomUUID();
  const [g1, g2, g3] = [await media.createGenre(prefix + 'a'), await media.createGenre(prefix + 'b'), await media.createGenre(prefix + 'c')];
  const base = await media.createMovie({ title: prefix + '-base', year: 2026, genreIds: [g1.id, g2.id] });
  const other = await media.createMovie({ title: prefix + '-other', year: 2026, genreIds: [g1.id, g2.id, g3.id] });
  try {
    const similar = await media.similar(base.id);
    const item = similar.find(m => m.id === other.id);
    assert.ok(item);
    assert.deepEqual(item.genres.map(g => g.id).sort(), [g1.id, g2.id, g3.id].sort(), '#10: not trimmed to the shared genres');
  } finally {
    await media.removeMovie(base.id); await media.removeMovie(other.id);
    for (const g of [g1, g2, g3]) await media.deleteGenre(g.id);
  }
  const blocked = await newUser();
  await repo(UserEntity).update(blocked.id, { isBlocked: true });
  const status = async (email, password) => auth.login({ email, password }).then(() => 200, e => e.getStatus());
  assert.equal(await status(blocked.email, 'wrong-password-1'), 401, 'Blocked status is not revealed without the password');
  assert.equal(await status(blocked.email, 'abcdefgh'), 403);
  const ghost = randomUUID() + '@example.com';
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push(await status(ghost, 'wrong-password-1'));
  assert.deepEqual(codes, [401, 401, 401, 401, 403, 403], 'Unknown e-mails lock out exactly like existing ones');
  await removeUser(blocked.id);
});

test('CLIENT_URL may list several origins: CORS uses all, links use the first', () => {
  const { clientOrigins, configuration } = require('../dist/config/configuration.js');
  const keys = ['CLIENT_URL', 'NODE_ENV', 'JWT_SECRET', 'DB_PASSWORD'];
  const previous = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    // Значення за замовчуванням перевіряємо поза production, бо там CLIENT_URL обов'язковий
    process.env.NODE_ENV = 'development';
    process.env.CLIENT_URL = 'https://a.example/, https://b.example';
    assert.deepEqual(clientOrigins(), ['https://a.example', 'https://b.example']);
    assert.equal(configuration().clientUrl, 'https://a.example');
    delete process.env.CLIENT_URL;
    assert.equal(configuration().clientUrl, 'http://localhost:5173');
    // У production без CLIENT_URL конфігурація має відхилятися, зі списком посилання бере перший origin
    process.env.NODE_ENV = 'production';
    process.env.JWT_SECRET = 'x'.repeat(40);
    process.env.DB_PASSWORD = 'not-the-demo-password';
    assert.throws(() => configuration(), /CLIENT_URL/);
    process.env.CLIENT_URL = 'https://a.example/, https://b.example';
    assert.equal(configuration().clientUrl, 'https://a.example');
  } finally {
    for (const k of keys) { if (previous[k] === undefined) delete process.env[k]; else process.env[k] = previous[k]; }
  }
});

test('#12 search treats % and _ literally; #13 catalog DTOs are built from grouped queries', async () => {
  const tag = randomUUID().slice(0, 8);
  const literal = await media.createMovie({ title: `Lit-${tag}-100%_x`, year: 2026 });
  const decoy = await media.createMovie({ title: `Lit-${tag}-100abcx`, year: 2026 });
  const viewer = await newUser(), other = await newUser();
  try {
    const find = async search => (await media.listMovies({ search, page: 1, limit: 50 })).items.map(m => m.id);
    assert.deepEqual(await find(`${tag}-100%_`), [literal.id], '% and _ are not wildcards');
    assert.deepEqual(await find('%'), [literal.id], 'a lone % matches only titles containing it');
    assert.deepEqual(await find(`${tag}-100\\`), [], 'backslash is literal too');
    assert.equal((await find(`${tag.toUpperCase()}-100`)).length, 2, 'search stays case-insensitive');
    assert.equal((await users.list('%', 1, 20)).items.length, 0);
    await media.setRating(literal.id, viewer.id, 9); await media.setRating(literal.id, other.id, 6);
    await media.setRating(decoy.id, other.id, 4);
    await media.toggleFavorite(decoy.id, viewer.id);
    const items = (await media.listMovies({ search: tag, page: 1, limit: 20 }, viewer.id)).items;
    const byId = Object.fromEntries(items.map(m => [m.id, m]));
    assert.equal(byId[literal.id].averageRating, 7.5); assert.equal(byId[literal.id].userRating, 9); assert.equal(byId[literal.id].isFavorite, false);
    assert.equal(byId[decoy.id].averageRating, 4); assert.equal(byId[decoy.id].userRating, null); assert.equal(byId[decoy.id].isFavorite, true);
    const guest = (await media.listMovies({ search: tag, page: 1, limit: 20 })).items;
    assert.ok(guest.every(m => m.userRating === null && m.isFavorite === false));
    assert.deepEqual(await media.toDtos([]), []);
  } finally {
    await media.removeMovie(literal.id); await media.removeMovie(decoy.id);
    await removeUser(viewer.id); await removeUser(other.id);
  }
});

test('#14 a failed video replacement keeps the movie playable; #15 conversion leftovers are cleaned up', async () => {
  const { TranscodeService } = require('../dist/modules/media/transcode.service.js');
  const { MASTERS_DIR, VIDEOS_DIR } = require('../dist/modules/media/media.constants.js');
  const { mkdir, writeFile, utimes, access } = require('node:fs/promises');
  const service = new TranscodeService(repo(MovieEntity));
  const finish = async id => { for (let i = 0; i < 100; i++) { const s = (await repo(MovieEntity).findOneBy({ id })).transcodeStatus; if (s !== 'processing') return s; await new Promise(r => setTimeout(r, 50)); } };
  const withVideo = await media.createMovie({ title: 'Replace-' + randomUUID(), year: 2026 });
  const withoutVideo = await media.createMovie({ title: 'Fresh-' + randomUUID(), year: 2026 });
  try {
    await repo(MovieEntity).update(withVideo.id, { video480: 'kept.mp4' });
    await service.enqueue(withVideo.id, 'no-such-master.mp4'); assert.equal(await finish(withVideo.id), 'ready', 'old renditions still work');
    assert.equal(service.jobInfo(withVideo.id).status, 'failed', 'the job itself reports the error');
    await service.enqueue(withoutVideo.id, 'no-such-master.mp4'); assert.equal(await finish(withoutVideo.id), 'failed');
  } finally { await media.removeMovie(withVideo.id); await media.removeMovie(withoutVideo.id); }

  await mkdir(MASTERS_DIR, { recursive: true }); await mkdir(VIDEOS_DIR, { recursive: true });
  const tag = randomUUID(); const longAgo = new Date(Date.now() - 3 * 3600_000);
  const scratch = join(MASTERS_DIR, '.remote-' + tag), fresh = join(MASTERS_DIR, '.audio-' + tag);
  const orphan = join(VIDEOS_DIR, `9-${tag}-orphan-480p.mp4`), young = join(VIDEOS_DIR, `9-${tag}-young-480p.mp4`), kept = join(VIDEOS_DIR, `9-${tag}-kept-720p.mp4`);
  const exists = path => access(path).then(() => true, () => false);
  const holder = await media.createMovie({ title: 'Holder-' + tag, year: 2026 });
  try {
    await mkdir(scratch); await mkdir(fresh);
    for (const file of [orphan, young, kept]) await writeFile(file, 'x');
    for (const path of [scratch, orphan, kept]) await utimes(path, longAgo, longAgo);
    await repo(MovieEntity).update(holder.id, { video720: `9-${tag}-kept-720p.mp4` });
    const { removed } = await service.cleanupOrphans();
    assert.ok(removed.includes(scratch) && removed.includes(orphan));
    assert.equal(await exists(scratch), false); assert.equal(await exists(orphan), false);
    assert.equal(await exists(fresh), true, 'recent scratch may belong to a running job');
    assert.equal(await exists(young), true); assert.equal(await exists(kept), true, 'referenced renditions stay');
  } finally {
    await media.removeMovie(holder.id);
    for (const path of [scratch, fresh]) await require('node:fs/promises').rm(path, { recursive: true, force: true });
    for (const file of [orphan, young, kept]) await require('node:fs/promises').rm(file, { force: true });
  }
});

test('#16 replaced posters and avatars are removed once unreferenced', async () => {
  const { POSTERS_DIR } = require('../dist/modules/media/media.constants.js');
  const { removeImageIfUnused } = require('../dist/modules/media/image-upload.js');
  const { mkdir, writeFile, access } = require('node:fs/promises');
  await mkdir(POSTERS_DIR, { recursive: true });
  const exists = name => access(join(POSTERS_DIR, name)).then(() => true, () => false);
  const make = async kind => { const name = `${kind}-${randomUUID()}.png`; await writeFile(join(POSTERS_DIR, name), 'x'); return name; };
  const [first, second, avatarOld, avatarNew] = [await make('poster'), await make('poster'), await make('avatar'), await make('avatar')];
  const movie = await media.createMovie({ title: 'Poster-' + randomUUID(), year: 2026 }, first);
  const user = await newUser();
  try {
    await media.updateMovie(movie.id, { year: 2027 });
    assert.equal(await exists(first), true, 'no new poster: nothing is removed');
    await media.updateMovie(movie.id, {}, second);
    assert.equal(await exists(first), false); assert.equal(await exists(second), true);
    await repo(UserEntity).update(user.id, { avatarUrl: '/api/media/posters/' + avatarOld });
    await users.updateMe(user.id, { avatarUrl: '/api/media/posters/' + avatarNew });
    assert.equal(await exists(avatarOld), false); assert.equal(await exists(avatarNew), true);
    await users.updateMe(user.id, { avatarUrl: 'https://example.com/a.png' });
    assert.equal(await exists(avatarNew), false);
    assert.equal(await removeImageIfUnused(db, 'https://example.com/a.png'), false);
    assert.equal(await removeImageIfUnused(db, '/api/media/posters/../../secret.png'), false);
  } finally {
    await media.removeMovie(movie.id); await removeUser(user.id);
    for (const name of [first, second, avatarOld, avatarNew]) await require('node:fs/promises').rm(join(POSTERS_DIR, name), { force: true });
  }
});

test('#17 e-mail buttons, currency and secure SMTP port', async () => {
  const { MailService } = require('../dist/modules/mail/mail.service.js');
  const make = port => new MailService({ get: key => key === 'smtp' ? { host: 'localhost', port, user: '', pass: '', from: 'T <t@example.com>' } : 'https://cinema.example' });
  assert.equal(make(465).transporter.options.secure, true); assert.equal(make(587).transporter.options.secure, false);
  const service = make(1025); const sent = [];
  service.transporter = { sendMail: async message => { sent.push(message); } };
  service.sendWelcome('a@example.com', 'Ann'); service.sendReceipt('a@example.com', { tier: 'basic', period: 'monthly', amount: 4.5, currency: 'eur', endsAt: new Date() });
  service.sendReceipt('a@example.com', { tier: 'basic', period: 'monthly', amount: 4.5, currency: 'bad!', endsAt: new Date() }, 'uk');
  assert.match(sent[0].html, /<a href="https:\/\/cinema\.example\/?"/); assert.match(sent[1].html, /<a href="https:\/\/cinema\.example\/?"/);
  assert.match(sent[1].html, /Charged: €4\.50/); assert.doesNotMatch(sent[1].html, /\$4\.50/);
  assert.match(sent[2].html, /Списано: 4\.50 BAD!/);
});

test('#18 a watched movie rated below 6 stops influencing recommendations and is not recommended', async () => {
  const { RecommendationsService } = require('../dist/modules/recommendations/recommendations.service.js');
  const tag = randomUUID();
  const [liked, disliked, other] = [await media.createGenre('L-' + tag), await media.createGenre('D-' + tag), await media.createGenre('O-' + tag)];
  const likedMovie = await media.createMovie({ title: 'Liked-' + tag, year: 2026, genreIds: [liked.id] });
  const dislikedMovie = await media.createMovie({ title: 'Disliked-' + tag, year: 2026, genreIds: [disliked.id] });
  const candidateLiked = await media.createMovie({ title: 'CandL-' + tag, year: 2026, genreIds: [liked.id] });
  const candidateDisliked = await media.createMovie({ title: 'CandD-' + tag, year: 2026, genreIds: [disliked.id] });
  const user = await newUser();
  try {
    await media.setRating(likedMovie.id, user.id, 9);
    await media.setRating(dislikedMovie.id, user.id, 2); await media.saveProgress(dislikedMovie.id, user.id, 50, 100);
    const rows = await repo(MovieEntity).query(RecommendationsService.SQL, [user.id]);
    const ids = rows.map(r => Number(r.id));
    assert.ok(ids.includes(candidateLiked.id), 'liked genre is recommended');
    assert.equal(ids.includes(candidateDisliked.id), false, 'disliked-but-watched genre adds no weight');
    assert.equal(ids.includes(dislikedMovie.id) || ids.includes(likedMovie.id), false, 'seen movies are never recommended');
  } finally {
    for (const m of [likedMovie, dislikedMovie, candidateLiked, candidateDisliked]) await media.removeMovie(m.id);
    for (const g of [liked, disliked, other]) await media.deleteGenre(g.id);
    await removeUser(user.id);
  }
});

test('#19 remote renditions are proxied after the subscription check, never redirected', async () => {
  const http = require('node:http'); const { PassThrough } = require('node:stream');
  const server = http.createServer((req, res) => {
    const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '');
    if (m) { res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': `bytes ${m[1]}-${m[2]}/10`, 'Content-Length': +m[2] - +m[1] + 1 }); res.end('0123456789'.slice(+m[1], +m[2] + 1)); }
    else { res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': 10 }); res.end(req.method === 'HEAD' ? undefined : '0123456789'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/v.mp4`;
  const movie = await media.createMovie({ title: 'Remote-' + randomUUID(), year: 2026 });
  const fakeResponse = () => Object.assign(new PassThrough(), { headers: {}, statusCode: 0, redirected: null,
    status(code) { this.statusCode = code; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
    redirect(target) { this.redirected = target; this.end(); } });
  const body = res => new Promise(resolve => { const parts = []; res.on('data', c => parts.push(c)); res.on('end', () => resolve(Buffer.concat(parts).toString())); res.on('close', () => resolve(Buffer.concat(parts).toString())); });
  try {
    await repo(MovieEntity).update(movie.id, { video480: url });
    const entity = await media.getMovieEntity(movie.id);
    const res = fakeResponse(); media.stream(entity, '480p', 'bytes=2-4', { on() {} }, res);
    assert.equal(await body(res), '234'); assert.equal(res.statusCode, 206); assert.equal(res.redirected, null);
    assert.equal(res.headers['content-range'], 'bytes 2-4/10');
    const full = fakeResponse(); media.stream(entity, '480p', undefined, { on() {} }, full);
    assert.equal(await body(full), '0123456789'); assert.equal(full.redirected, null);
    const head = fakeResponse(); media.headStream(entity, '480p', head); await body(head);
    assert.equal(head.statusCode, 200); assert.equal(head.redirected, null);
    await repo(MovieEntity).update(movie.id, { video480: 'http://127.0.0.1:1/unreachable.mp4' });
    const broken = fakeResponse(); media.stream(await media.getMovieEntity(movie.id), '480p', undefined, { on() {} }, broken); await body(broken);
    assert.equal(broken.statusCode, 502);
  } finally { server.close(); await media.removeMovie(movie.id); }
});
