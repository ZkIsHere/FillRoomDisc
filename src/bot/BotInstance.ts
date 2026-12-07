import { Client, Events, GatewayIntentBits, type VoiceState } from 'discord.js';
import { Backoff } from '../backoff.js';
import type { ResolvedBotConfig } from '../config.js';
import type { Logger } from '../logger.js';
import { describeError, isFatalCloseCode, isFatalLoginError } from './errors.js';
import { VoiceKeeper } from './VoiceKeeper.js';

/** Overall lifecycle state for a {@link BotInstance}. */
export type BotStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'fatal'
  | 'stopped';

/** Options for {@link BotInstance}. */
export interface BotInstanceOptions {
  /** Per-bot logger (already bound to bot name/guild/channel fields). */
  logger: Logger;
}

/** Maximum time `start()` waits for the first ready/fatal outcome. */
const START_SETTLE_TIMEOUT_MS = 30_000;

/**
 * Owns one Discord client and its voice keeper.
 *
 * The instance runs a supervisor loop: each iteration creates a fresh client,
 * logs it in with exponential backoff, starts voice, then waits for the session
 * to be invalidated. Fatal login errors and permanent close codes mark this bot
 * (and only this bot) fatal so other bots in the same process are unaffected.
 */
export class BotInstance {
  /** Fully resolved configuration for this bot. */
  readonly config: ResolvedBotConfig;

  private readonly logger: Logger;
  private readonly loginBackoff: Backoff;

  private client: Client | null = null;
  private readyClient: Client | null = null;
  private voiceKeeper: VoiceKeeper | null = null;
  private voiceStart: Promise<void> | null = null;

  private status: BotStatus = 'idle';
  private stopped = false;
  private supervising = false;

  private startPromise: Promise<void> | null = null;
  private startSettled = false;
  private resolveStart: (() => void) | null = null;
  private startTimer: ReturnType<typeof setTimeout> | null = null;

  private runtimeTeardown: Promise<void> | null = null;

  private invalidationSignalled = false;
  private invalidationResolve: (() => void) | null = null;

  private sleepTimer: ReturnType<typeof setTimeout> | null = null;
  private sleepResolve: (() => void) | null = null;

  private readonly clientCleanups = new WeakMap<Client, Array<() => void>>();

  /**
   * Indirection around the fatal check so TypeScript does not over-narrow the
   * mutable status field across `await` boundaries in the supervisor loop.
   */
  private isFatal(): boolean {
    return this.status === 'fatal';
  }

  /**
   * Creates a bot instance.
   * @param config - Fully resolved bot configuration.
   * @param options - Runtime options (per-bot logger).
   */
  constructor(config: ResolvedBotConfig, options: BotInstanceOptions) {
    this.config = config;
    this.logger = options.logger;
    this.loginBackoff = new Backoff({
      baseDelayMs: config.reconnect.baseDelayMs,
      maxDelayMs: config.reconnect.maxDelayMs,
      maxAttempts: config.reconnect.maxAttempts,
    });
  }

  /**
   * Starts the bot.
   *
   * Resolves once the bot is ready and a first voice-join attempt has been
   * made, on a fatal condition, or after a bounded timeout (~30s). Transient
   * failures keep retrying in the background. Never rejects.
   */
  async start(): Promise<void> {
    if (this.stopped) return;
    if (this.startPromise !== null) return this.startPromise;

    if (this.status === 'idle') this.status = 'connecting';

    this.startPromise = new Promise<void>((resolve) => {
      this.resolveStart = resolve;
    });

    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      this.logger.warn(
        { timeoutMs: START_SETTLE_TIMEOUT_MS, status: this.getStatus() },
        'Initial start did not settle in time; continuing retries in the background',
      );
      this.settleStart();
    }, START_SETTLE_TIMEOUT_MS);

    void this.runSupervisor();
    return this.startPromise;
  }

  /**
   * Stops this bot: stops voice, destroys the client, clears timers. Idempotent.
   */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.status = 'stopped';

    this.cancelSleep();
    this.signalInvalidation();
    this.settleStart();

    await this.teardownRuntime();
    this.logger.info('Bot stopped');
  }

  /**
   * Returns the current overall status.
   *
   * Voice-keeper fatality is reflected here even when the gateway client is
   * still connected, so supervisors can distinguish "retrying" from "dead".
   */
  getStatus(): BotStatus {
    if (this.stopped) return 'stopped';
    if (this.isFatal()) return 'fatal';

    const voiceStatus = this.voiceKeeper?.status;
    if (voiceStatus === 'fatal') return 'fatal';

    const clientReady = this.client !== null && this.readyClient === this.client && this.client.isReady();
    if (clientReady) {
      return voiceStatus === 'connected' ? 'connected' : 'reconnecting';
    }

    if (this.status === 'connected') return 'reconnecting';
    return this.status;
  }

  /**
   * Supervisor loop owning client lifecycle and reconnect backoff.
   */
  private async runSupervisor(): Promise<void> {
    if (this.supervising) return;
    this.supervising = true;

    try {
      while (!this.stopped && this.status !== 'fatal') {
        this.invalidationSignalled = false;
        const client = this.buildClient();
        this.client = client;
        this.readyClient = null;

        try {
          await client.login(this.config.token);
        } catch (error) {
          if (this.stopped || this.isFatal()) {
            await this.destroyClient(client);
            return;
          }

          if (isFatalLoginError(error)) {
            const description = describeError(error);
            await this.destroyClient(client);
            this.markFatal('login-fatal', `Fatal login error; not retrying this bot: ${description}`);
            return;
          }

          await this.destroyClient(client);
          if (this.stopped || this.isFatal()) return;

          const step = this.loginBackoff.next();
          if (step === null) {
            this.markFatal(
              'login-retries',
              `Login retry attempts exhausted after ${this.loginBackoff.attempt} attempt(s).`,
            );
            return;
          }

          this.logger.warn(
            { attempt: step.attempt, delayMs: step.delayMs, error: describeError(error) },
            'Login failed; retrying with backoff',
          );
          await this.sleep(step.delayMs);
          continue;
        }

        if (this.stopped || this.isFatal()) {
          await this.destroyClient(client);
          return;
        }
        if (this.client !== client) continue;

        this.loginBackoff.reset();
        this.handleClientReady(client);
        this.logger.info('Discord login successful; bot is online');

        await this.waitForInvalidation();
        if (this.stopped || this.isFatal()) {
          await this.destroyClient(client);
          return;
        }

        this.logger.warn('Gateway session invalidated; recreating client');
        await this.stopVoiceKeeper();
        await this.destroyClient(client);

        const step = this.loginBackoff.next();
        if (step === null) {
          this.markFatal(
            'session-invalidated-retries',
            `Client recreate attempts exhausted after ${this.loginBackoff.attempt} attempt(s).`,
          );
          return;
        }

        this.logger.warn(
          { attempt: step.attempt, delayMs: step.delayMs },
          'Recreating Discord client with backoff',
        );
        await this.sleep(step.delayMs);
      }
    } catch (error) {
      this.logger.error({ error: describeError(error) }, 'Bot supervisor failed unexpectedly');
      this.markFatal(
        'supervisor',
        `Bot supervisor encountered an unexpected error: ${describeError(error)}`,
      );
    } finally {
      this.supervising = false;
    }
  }

  /**
   * Creates a client with the minimum non-privileged intents and attaches
   * lifecycle handlers.
   */
  private buildClient(): Client {
    const client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
    });
    this.attachClientListeners(client);
    return client;
  }

  /**
   * Registers all gateway/client event handlers for one client.
   */
  private attachClientListeners(client: Client): void {
    const cleanups: Array<() => void> = [];

    const isCurrent = (): boolean => this.client === client && !this.stopped;

    const onReady = (): void => {
      if (!isCurrent()) return;
      this.logger.info('Discord client ready');
      this.loginBackoff.reset();
      this.handleClientReady(client);
    };

    const onError = (error: unknown): void => {
      if (!isCurrent()) return;
      this.logger.error({ error: describeError(error) }, 'Discord client error (continuing)');
    };

    const onShardError = (error: unknown, shardId: number): void => {
      if (!isCurrent()) return;
      this.logger.warn(
        { shardId, error: describeError(error) },
        'Gateway shard error (discord.js will handle reconnection)',
      );
    };

    const onShardDisconnect = (closeEvent: { code: number; reason?: string }, shardId: number): void => {
      if (!isCurrent()) return;
      if (isFatalCloseCode(closeEvent.code)) {
        this.markFatal(
          'shard-disconnect-fatal',
          `Gateway shard ${shardId} disconnected with fatal close code ${closeEvent.code}; ` +
            'this bot will not retry.',
        );
        return;
      }
      this.logger.warn(
        { shardId, code: closeEvent.code, reason: closeEvent.reason },
        'Gateway shard disconnected; waiting for discord.js to reconnect',
      );
    };

    const onGatewayResume = (shardId: number): void => {
      if (!isCurrent() || this.isFatal()) return;
      this.logger.info({ shardId }, 'Gateway shard resumed; ensuring voice connection');
      const keeper = this.voiceKeeper;
      if (keeper !== null) {
        void keeper.ensureConnected('gateway-resume').catch((error: unknown) => {
          this.logger.warn({ error: describeError(error) }, 'Voice re-ensure after gateway resume failed');
        });
      }
    };

    const onInvalidated = (): void => {
      if (!isCurrent()) return;
      this.logger.warn('Gateway session invalidated; client will be recreated');
      this.signalInvalidation();
    };

    const onVoiceStateUpdate = (oldState: VoiceState, newState: VoiceState): void => {
      if (!isCurrent() || this.isFatal()) return;
      const botId = client.user?.id;
      if (botId === undefined || newState.id !== botId) return;
      if (newState.channelId === this.config.voiceChannelId) return;

      this.logger.warn(
        { from: oldState.channelId, to: newState.channelId, target: this.config.voiceChannelId },
        'Bot is no longer in the target voice channel; rejoining',
      );
      const keeper = this.voiceKeeper;
      if (keeper !== null) {
        void keeper.ensureConnected('voice-state-changed').catch((error: unknown) => {
          this.logger.warn(
            { error: describeError(error) },
            'Voice rejoin after voice-state change failed',
          );
        });
      }
    };

    const onChannelDelete = (channel: { id: string }): void => {
      if (!isCurrent()) return;
      if (channel.id !== this.config.voiceChannelId) return;
      this.markFatal(
        'channel-deleted',
        `Target voice channel ${channel.id} was deleted; this bot cannot continue. ` +
          'Update voice_channel and restart.',
      );
    };

    const onGuildUnavailable = (guild: { id: string }): void => {
      if (!isCurrent()) return;
      if (guild.id !== this.config.guildId) return;
      this.logger.warn({ guildId: guild.id }, 'Target guild is unavailable; retries will continue');
    };

    client.on(Events.ClientReady, onReady);
    cleanups.push(() => client.off(Events.ClientReady, onReady));

    client.on(Events.Error, onError);
    cleanups.push(() => client.off(Events.Error, onError));

    client.on(Events.ShardError, onShardError);
    cleanups.push(() => client.off(Events.ShardError, onShardError));

    client.on(Events.ShardDisconnect, onShardDisconnect);
    cleanups.push(() => client.off(Events.ShardDisconnect, onShardDisconnect));

    client.on(Events.ShardReady, onGatewayResume);
    cleanups.push(() => client.off(Events.ShardReady, onGatewayResume));

    client.on(Events.ShardResume, onGatewayResume);
    cleanups.push(() => client.off(Events.ShardResume, onGatewayResume));

    client.on(Events.Invalidated, onInvalidated);
    cleanups.push(() => client.off(Events.Invalidated, onInvalidated));

    client.on(Events.VoiceStateUpdate, onVoiceStateUpdate);
    cleanups.push(() => client.off(Events.VoiceStateUpdate, onVoiceStateUpdate));

    client.on(Events.ChannelDelete, onChannelDelete);
    cleanups.push(() => client.off(Events.ChannelDelete, onChannelDelete));

    client.on(Events.GuildUnavailable, onGuildUnavailable);
    cleanups.push(() => client.off(Events.GuildUnavailable, onGuildUnavailable));

    this.clientCleanups.set(client, cleanups);
  }
  /**
   * Handles a ready client exactly once per client instance and starts voice.
   */
  private handleClientReady(client: Client): void {
    if (this.client !== client || this.stopped || this.isFatal()) return;
    if (this.readyClient === client) return;

    this.readyClient = client;
    this.status = 'connected'; // gateway connected; getStatus() refines with voice state
    this.logger.info({ userId: client.user?.id }, 'Discord gateway connected');

    if (this.voiceKeeper === null) {
      const keeper = new VoiceKeeper(client, this.config, this.logger);
      keeper.onFatal = (reason: string): void => {
        this.markFatal('voice-fatal', `Voice keeper can no longer retry (${reason}).`);
      };
      this.voiceKeeper = keeper;

      this.voiceStart = keeper
        .start()
        .catch((error: unknown) => {
          this.logger.warn({ error: describeError(error) }, 'Initial voice start failed');
        })
        .finally(() => {
          this.settleStart();
        });
      return;
    }

    void this.voiceKeeper.ensureConnected('gateway-ready').catch((error: unknown) => {
      this.logger.warn({ error: describeError(error) }, 'Voice ensure after ready failed');
    });
  }

  /**
   * Stops and forgets the current voice keeper.
   */
  private async stopVoiceKeeper(): Promise<void> {
    const keeper = this.voiceKeeper;
    this.voiceKeeper = null;
    this.voiceStart = null;
    this.readyClient = null;
    if (keeper === null) return;
    try {
      await keeper.stop();
    } catch (error) {
      this.logger.debug({ error: describeError(error) }, 'Error stopping voice keeper');
    }
  }

  /**
   * Tears down the runtime once (voice + client). Used by stop and fatal paths.
   */
  private async teardownRuntime(): Promise<void> {
    if (this.runtimeTeardown !== null) return this.runtimeTeardown;

    const teardown = (async (): Promise<void> => {
      await this.stopVoiceKeeper();
      const client = this.client;
      if (client !== null) {
        await this.destroyClient(client);
      }
    })();

    this.runtimeTeardown = teardown;
    try {
      await teardown;
    } finally {
      if (this.runtimeTeardown === teardown) this.runtimeTeardown = null;
    }
  }

  /**
   * Removes listeners and destroys a client (idempotent for already-destroyed clients).
   */
  private async destroyClient(client: Client): Promise<void> {
    this.runClientCleanups(client);
    if (this.client === client) this.client = null;
    if (this.readyClient === client) this.readyClient = null;

    try {
      await client.destroy();
    } catch (error) {
      this.logger.debug({ error: describeError(error) }, 'Error while destroying Discord client');
    }
  }

  /**
   * Runs and clears all registered listeners for a client.
   */
  private runClientCleanups(client: Client): void {
    const cleanups = this.clientCleanups.get(client);
    if (cleanups === undefined) return;
    this.clientCleanups.delete(client);
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        // Listener removal must never throw during shutdown.
      }
    }
  }

  /**
   * Transitions this bot into the fatal state and tears down its runtime.
   */
  private markFatal(reason: string, message: string): void {
    if (this.stopped || this.isFatal()) return;

    this.status = 'fatal';
    this.cancelSleep();
    this.signalInvalidation();
    this.settleStart();
    this.logger.error({ reason }, message);
    void this.teardownRuntime();
  }

  /**
   * Resolves the start() promise once (ready, fatal, or timeout).
   */
  private settleStart(): void {
    if (this.startSettled) return;
    this.startSettled = true;
    if (this.startTimer !== null) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
    }
    const resolve = this.resolveStart;
    this.resolveStart = null;
    resolve?.();
  }

  /**
   * Signals any waiter that the current client session is over.
   */
  private signalInvalidation(): void {
    this.invalidationSignalled = true;
    const resolve = this.invalidationResolve;
    this.invalidationResolve = null;
    resolve?.();
  }

  /**
   * Awaits the next invalidation/stop/fatal signal.
   */
  private waitForInvalidation(): Promise<void> {
    if (this.invalidationSignalled) {
      this.invalidationSignalled = false;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.invalidationResolve = resolve;
    });
  }

  /**
   * Cancellable backoff sleep used between login attempts.
   */
  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      this.sleepResolve = resolve;
      this.sleepTimer = setTimeout(() => {
        this.sleepTimer = null;
        const complete = this.sleepResolve;
        this.sleepResolve = null;
        complete?.();
      }, ms);
    });
  }

  /**
   * Cancels a pending backoff sleep (used by stop/fatal).
   */
  private cancelSleep(): void {
    if (this.sleepTimer !== null) {
      clearTimeout(this.sleepTimer);
      this.sleepTimer = null;
    }
    const resolve = this.sleepResolve;
    this.sleepResolve = null;
    resolve?.();
  }
}
