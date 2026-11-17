import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import { existsSync } from 'node:fs';
import type { AppConfig } from './config';
import { audit } from './core/audit';
import type { ActorRef } from './core/context';
import { createPrisma } from './db';
import type { Deps } from './deps';
import { BackupService } from './core/backups';
import { EventBus } from './core/events';
import { SettingsService } from './core/settings';
import { inTestData, runInScope, scopedDb } from './core/dbscope';
import { CloudShops } from './core/shops';
import { SyncAgent, type SyncTransport } from './core/syncagent';
import type { RowChange } from './core/syncapply';
import { TestModeService } from './core/testmode';
import { UpdateService } from './core/updates';
import { registerCloudCapture } from './modules/sync/cloud';
import { APP_VERSION } from './modules/system/routes';
import { errorHandler } from './lib/errors';
import { PrintService } from './printing/service';
import { registerSessionHook, resetLocationCache } from './auth/session';
import { authRoutes } from './auth/routes';
import { setupRoutes } from './modules/setup/routes';
import { valueRoutes } from './modules/values/routes';
import { userRoutes } from './modules/users/routes';
import { adminRoutes } from './modules/admin/routes';
import { registerModuleRoutes } from './modules';
import { setUpMixPoolAtStart } from './modules/mixpaint/service';

/** sync_state key holding the online panel's PIN secret a shop took at its first link. */
const PANEL_PIN_SECRET = 'pin_secret';

declare module 'fastify' {
  interface FastifyInstance {
    deps: Deps;
  }
}

export async function buildApp(
  config: AppConfig,
  overrides: Partial<Deps> & { syncTransport?: SyncTransport } = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: config.logLevel },
    trustProxy: true,
    bodyLimit: 2 * 1024 * 1024,
  });

  const production = overrides.db ?? createPrisma(config.databaseUrl);
  if (config.mode === 'shop') {
    // The online panel's PIN secret, once this shop took it (usePanelPinSecret below).
    const saved = await production.syncState
      .findUnique({ where: { key: PANEL_PIN_SECRET } })
      .catch(() => null);
    const secret = (saved?.value as { secret?: string } | undefined)?.secret;
    if (secret) config.pinSecret = secret;
  }
  const events = overrides.events ?? new EventBus();
  // Set just below; the callback only runs later, when a copy is made or a user switched.
  let settings: SettingsService;
  const testMode = new TestModeService(production, config, () => {
    settings.invalidate();
    resetLocationCache();
    events.publish({ type: 'testmode' });
  });
  // Routes keep this one client; per request it is the real data, or the test copy for a user
  // in test mode (core/dbscope.ts).
  // The online panel serves several shops, each in its own copy database.
  const shops = config.mode === 'cloud' ? new CloudShops(production, config) : null;
  const db = scopedDb(
    production,
    () => testMode.current(),
    (id) => shops?.client(id) ?? null,
  );
  settings = overrides.settings ?? new SettingsService(db, config.mode !== 'cloud');
  if (shops) testMode.usersIn(db);
  const deps: Deps = {
    db,
    config,
    settings,
    events,
    printer: overrides.printer ?? new PrintService(settings, config, inTestData),
    backups: overrides.backups ?? new BackupService(db, config, settings, inTestData),
    testMode,
    // The shop server syncs with the cloud; the cloud only answers.
    sync:
      config.mode === 'shop'
        ? new SyncAgent(
            production,
            settings,
            APP_VERSION,
            {
              onApplied: (changes) => void afterOnlineChange(changes),
              runRequest: (route, by) => runShopRequest(route, by),
              pinSecret: (secret) => usePanelPinSecret(secret),
            },
            overrides.syncTransport,
          )
        : null,
    shops,
    updates:
      overrides.updates ??
      new UpdateService(
        production,
        config,
        settings,
        APP_VERSION,
        fetch,
        undefined,
        undefined,
        () => events.publish({ type: 'update' }),
      ),
  };
  /** Online changes reached the shop: fresh settings, screens reload, a first test user gets a copy. */
  async function afterOnlineChange(changes: RowChange[]) {
    settings.invalidate();
    resetLocationCache();
    events.publish({ type: 'testmode' });
    const switchedOn = changes.filter(
      (c) => c.table === 'users' && c.data?.test_mode === true && c.old?.test_mode !== true,
    ).length;
    if (switchedOn && (await production.user.count({ where: { testMode: true } })) === switchedOn)
      await testMode.rebuild().catch(() => undefined);
  }
  /**
   * A shop linked to the online panel takes the panel's PIN secret while it has no PIN of its own
   * yet (a new shop, before the owner's account arrives), so PINs set online work here. Kept in
   * sync_state (never synced) and used from then on, also after a restart. A shop that already
   * has PINs keeps its own secret: changing it would make every PIN there stop working.
   */
  async function usePanelPinSecret(secret: string): Promise<boolean> {
    if (secret === config.pinSecret) return true;
    if (secret.length < 16) return false;
    if (await production.user.count({ where: { pinHmac: { not: null } } })) return false;
    await production.syncState.upsert({
      where: { key: PANEL_PIN_SECRET },
      create: { key: PANEL_PIN_SECRET, value: { secret } },
      update: { value: { secret } },
    });
    config.pinSecret = secret;
    return true;
  }
  /** Asked for online, done here: a backup now, or a fresh test copy. */
  async function runShopRequest(route: string, by: ActorRef): Promise<string> {
    if (route === 'POST /api/test-mode/refresh') {
      await testMode.refresh(by);
      return 'The test copy was made again from the real data.';
    }
    if (route !== 'POST /api/backups') throw new Error('This server does not know that request.');
    const row = await deps.backups.run('MANUAL');
    if (!row) throw new Error('Backups are paused.');
    await audit(production, by, {
      action: 'backup.manual',
      entity: 'backup',
      entityId: row.id,
      after: { status: row.status },
    });
    if (row.status !== 'OK') throw new Error(`The backup failed: ${row.error}`);
    const mb = (Number(row.sizeBytes) / 1_048_576).toFixed(1);
    return `Backup made at the shop: ${row.path} (${mb} MB).`;
  }
  await testMode.start();
  app.decorate('deps', deps);
  app.setErrorHandler(errorHandler);

  // Every request starts on the real data; the session hook moves test-mode users to the copy.
  app.addHook('onRequest', (_req, _reply, done) => runInScope(done));
  await app.register(cookie);
  await app.register(websocket);
  registerSessionHook(app);
  if (config.mode === 'cloud') registerCloudCapture(app);

  app.get('/api/health', { config: { public: true } }, async () => ({
    ok: true,
    mode: config.mode,
    version: APP_VERSION,
    time: new Date(),
  }));

  await app.register(setupRoutes);
  await app.register(authRoutes);
  await app.register(valueRoutes);
  await app.register(userRoutes);
  await app.register(adminRoutes);
  await registerModuleRoutes(app);

  // In production the shop server also serves the built screens to every PC on the LAN.
  if (config.webDistDir && existsSync(config.webDistDir)) {
    // Wildcard serving picks up files from a new build without a restart; unknown paths fall
    // through to index.html so the screens' own routes work on reload.
    await app.register(fastifyStatic, { root: config.webDistDir });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Not found.' } });
      }
      return reply.sendFile('index.html');
    });
  }

  if (!config.disableSchedulers && config.mode === 'shop') {
    await setUpMixPoolAtStart(production, app.log);
    deps.backups.startScheduler();
    deps.sync?.start();
    await deps.updates.start();
  }

  app.addHook('onClose', async () => {
    await deps.sync?.close();
    await deps.backups.close();
    await deps.updates.close();
    await testMode.close();
    await shops?.close();
    await production.$disconnect();
  });

  return app;
}
