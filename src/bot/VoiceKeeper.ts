import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
  type AudioPlayer,
  type VoiceConnection,
  type VoiceConnectionState,
} from '@discordjs/voice';
import {
  ChannelType,
  PermissionFlagsBits,
  type Client,
  type Guild,
  type GuildBasedChannel,
  type VoiceChannel,
} from 'discord.js';
import { Backoff } from '../backoff.js';
import type { ResolvedBotConfig } from '../config.js';
import type { Logger } from '../logger.js';
import { describeError, isFatalCloseCode } from './errors.js';
import { SilenceStream } from './silence.js';

/** Lifecycle states for {@link VoiceKeeper}. */
export type VoiceKeeperStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'fatal';

/** Timeout for a single voice connection to reach the Ready state. */
const VOICE_READY_TIMEOUT_MS = 20_000;

/**
 * Returns a numeric property from an unknown error-like value.
 * @param error - Value to inspect.
 * @param field - Property name.
 * @returns The numeric value, if present and numeric.
 */
function numericField(error: unknown, field: string): number | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const value = (error as Record<string, unknown>)[field];
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/**
 * Detects a REST "Unknown Channel" (10003 / HTTP 404) error.
 * Those indicate the configured channel no longer exists and are permanent.
 */
function isUnknownChannelError(error: unknown): boolean {
  return numericField(error, 'code') === 10003 || numericField(error, 'status') === 404;
}

/**
 * Keeps one Discord client connected to its configured voice channel.
 *
 * Responsibilities:
 * - Resolve guild/channel and validate that the target is a real voice channel.
 * - Join with the configured self-mute/self-deafen flags.
 * - Detect disconnects and rejoin with exponential backoff.
 * - Run a watchdog that verifies both the connection state and the bot's
 *   cached voice state without extra REST calls.
 * - Optionally keep the connection alive by playing a continuous Opus silence
 *   stream (required by some clients/channels to remain "active").
 *
 * All public methods are safe to call concurrently; internal work is guarded by
 * a single in-flight promise and a generation counter so a stopped keeper can
 * never be resurrected by a late callback.
 */
export class VoiceKeeper {
  private readonly client: Client;
  private readonly config: ResolvedBotConfig;
  private readonly logger: Logger;
  private readonly backoff: Backoff;

  private currentStatus: VoiceKeeperStatus = 'idle';
  private stopped = false;
  private hasEverConnected = false;

  private connection: VoiceConnection | null = null;
  private player: AudioPlayer | null = null;

  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;

  private inFlight: Promise<void> | null = null;
  private generation = 0;

  private readonly connectionCleanups = new WeakMap<VoiceConnection, Array<() => void>>();

  /**
   * Optional fatal-state notification hook.
   *
   * Additive extension used by {@link BotInstance} to stop the client when the
   * keeper can no longer retry (permanent config error or exhausted attempts).
   */
  onFatal?: (reason: string) => void;

  /**
   * Creates a voice keeper for a single bot.
   * @param client - Logged-in discord.js client.
   * @param config - Fully resolved bot configuration.
   * @param logger - Per-bot logger (already includes bot/guild/channel fields).
   */
  constructor(client: Client, config: ResolvedBotConfig, logger: Logger) {
    this.client = client;
    this.config = config;
    this.logger = logger;
    this.backoff = new Backoff({
      baseDelayMs: config.reconnect.baseDelayMs,
      maxDelayMs: config.reconnect.maxDelayMs,
      maxAttempts: config.reconnect.maxAttempts,
    });
  }

  /** Current lifecycle state. */
  get status(): VoiceKeeperStatus {
    return this.currentStatus;
  }

  /**
   * Starts the watchdog and performs the first connection attempt.
   *
   * Resolves after the attempt succeeds or after a retry has been scheduled; it
   * never rejects and never waits for retries to finish.
   */
  async start(): Promise<void> {
    if (this.stopped || this.currentStatus === 'fatal') return;
    this.startWatchdog();
    await this.ensureConnected('start');
  }

  /**
   * Idempotently ensures the bot is connected to the configured voice channel.
   *
   * Concurrent callers share the same in-flight attempt. If the bot is already
   * connected to the target channel this is a no-op.
   *
   * @param reason - Short reason used in logs (e.g. `watchdog`, `gateway-resume`).
   */
  async ensureConnected(reason: string): Promise<void> {
    if (this.stopped || this.currentStatus === 'fatal') return;

    if (this.inFlight !== null) {
      this.logger.debug({ reason }, 'Voice connection attempt already in progress');
      return this.inFlight;
    }

    const generation = ++this.generation;
    const attempt = this.connect(generation, reason)
      .catch((error: unknown) => {
        if (!this.isActive(generation)) return;
        this.logger.warn(
          { reason, error: describeError(error) },
          'Voice connection attempt failed unexpectedly',
        );
        this.scheduleRetry(`error:${reason}`);
      })
      .finally(() => {
        if (this.inFlight === attempt) this.inFlight = null;
      });

    this.inFlight = attempt;
    return attempt;
  }

  /**
   * Stops the keeper: clears timers, detaches listeners, stops audio and
   * destroys the voice connection. Idempotent.
   */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.generation += 1;

    this.clearWatchdog();
    this.clearRetryTimer();
    this.clearStableTimer();

    const player = this.player;
    this.player = null;
    this.teardownConnection();
    if (player !== null) {
      try {
        player.stop(true);
      } catch (error) {
        this.logger.debug({ error: describeError(error) }, 'Error while stopping keep-alive player');
      }
    }

    this.currentStatus = 'idle';
    this.logger.info('Voice keeper stopped');
  }

  /**
   * Runs one connection attempt.
   * @param generation - Generation captured when the attempt started.
   * @param reason - Short reason used in logs.
   */
  private async connect(generation: number, reason: string): Promise<void> {
    if (!this.isActive(generation)) return;

    if (this.isConnectedToTarget()) {
      this.currentStatus = 'connected';
      this.logger.debug({ reason }, 'Already connected to the target voice channel');
      this.ensurePlayer();
      return;
    }

    this.currentStatus = this.hasEverConnected ? 'reconnecting' : 'connecting';
    this.logger.info(
      { reason, guildId: this.config.guildId, voiceChannelId: this.config.voiceChannelId },
      'Connecting to voice channel',
    );

    const guild = await this.resolveGuild(generation);
    if (guild === null) return;

    const channel = await this.resolveChannel(guild, generation);
    if (channel === null) return;

    if (!(await this.checkPermissions(guild, channel, generation))) return;
    if (!this.isActive(generation)) return;

    // Always detach and destroy an old connection before creating a new one so
    // duplicate connections can never be registered in @discordjs/voice.
    this.teardownConnection();
    if (!this.isActive(generation)) return;

    let connection: VoiceConnection;
    try {
      connection = joinVoiceChannel({
        channelId: this.config.voiceChannelId,
        guildId: this.config.guildId,
        adapterCreator: guild.voiceAdapterCreator,
        selfMute: this.config.isMuted,
        selfDeaf: this.config.isDeaf,
        group: this.client.user?.id ?? this.config.name,
      });
    } catch (error) {
      this.logger.warn(
        { reason, error: describeError(error) },
        'joinVoiceChannel failed; scheduling retry',
      );
      this.scheduleRetry(`join-failed:${reason}`);
      return;
    }

    this.connection = connection;
    this.attachConnectionListeners(connection, generation);

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, VOICE_READY_TIMEOUT_MS);
    } catch (error) {
      if (!this.isActive(generation) || this.connection !== connection) {
        this.destroyConnection(connection);
        return;
      }
      this.logger.warn(
        { reason, error: describeError(error) },
        `Voice connection did not become ready within ${VOICE_READY_TIMEOUT_MS}ms`,
      );
      this.teardownConnection();
      this.scheduleRetry(`ready-timeout:${reason}`);
      return;
    }

    if (!this.isActive(generation) || this.connection !== connection) {
      this.destroyConnection(connection);
      return;
    }

    this.handleConnectionReady(connection, 'joined');
  }

  /**
   * Resolves the target guild from cache, falling back to a REST fetch.
   * @returns The guild, or null when the attempt should be retried.
   */
  private async resolveGuild(generation: number): Promise<Guild | null> {
    const cached = this.client.guilds.cache.get(this.config.guildId);
    if (cached !== undefined) return cached;

    try {
      const fetched = await this.client.guilds.fetch(this.config.guildId);
      if (!this.isActive(generation)) return null;
      return fetched;
    } catch (error) {
      if (this.isActive(generation)) {
        this.logger.warn(
          { guildId: this.config.guildId, error: describeError(error) },
          'Unable to resolve guild; will retry',
        );
        this.scheduleRetry('guild-unavailable');
      }
      return null;
    }
  }

  /**
   * Resolves and validates the configured voice channel.
   * Marks the keeper fatal for permanent errors (missing/wrong-type channel).
   */
  private async resolveChannel(guild: Guild, generation: number): Promise<VoiceChannel | null> {
    const channelId = this.config.voiceChannelId;
    let channel: GuildBasedChannel | null | undefined;

    try {
      channel = guild.channels.cache.get(channelId) ?? (await guild.channels.fetch(channelId));
    } catch (error) {
      if (!this.isActive(generation)) return null;
      if (isUnknownChannelError(error)) {
        this.markFatal(
          'channel-missing',
          `Voice channel ${channelId} does not exist (Unknown Channel). Fix voice_channel in the config.`,
        );
        return null;
      }
      this.logger.warn(
        { voiceChannelId: channelId, error: describeError(error) },
        'Unable to fetch voice channel; will retry',
      );
      this.scheduleRetry('channel-fetch-failed');
      return null;
    }

    if (channel === null || channel === undefined) {
      this.markFatal(
        'channel-missing',
        `Voice channel ${channelId} was not found. Fix voice_channel in the config.`,
      );
      return null;
    }

    if (channel.type !== ChannelType.GuildVoice) {
      this.markFatal(
        'channel-not-voice',
        `Channel ${channelId} is not a voice channel (type=${channel.type}). ` +
          'voice_channel must point to a ChannelType.GuildVoice channel.',
      );
      return null;
    }

    return channel as VoiceChannel;
  }

  /**
   * Verifies ViewChannel + Connect permissions when the bot member is cached.
   * Missing permissions are treated as fixable: the caller retries with backoff.
   * @returns True when the join should proceed.
   */
  private async checkPermissions(
    guild: Guild,
    channel: VoiceChannel,
    generation: number,
  ): Promise<boolean> {
    let member = guild.members.me;
    if (member === null) {
      try {
        member = await guild.members.fetchMe();
      } catch (error) {
        this.logger.debug(
          { error: describeError(error) },
          'Bot member not resolvable yet; skipping permission check',
        );
        return this.isActive(generation);
      }
    }
    if (!this.isActive(generation)) return false;
    if (member === null) return true;

    const permissions = member.permissionsIn(channel);
    const missing: string[] = [];
    if (!permissions.has(PermissionFlagsBits.ViewChannel)) missing.push('ViewChannel');
    if (!permissions.has(PermissionFlagsBits.Connect)) missing.push('Connect');

    if (missing.length > 0) {
      this.logger.error(
        { missing, guildId: this.config.guildId, voiceChannelId: this.config.voiceChannelId },
        `Missing voice permissions (${missing.join(', ')}). Grant them to the bot; will retry.`,
      );
      this.scheduleRetry('missing-permissions');
      return false;
    }

    return true;
  }

  /**
   * Registers connection state/error listeners for one connection.
   */
  private attachConnectionListeners(connection: VoiceConnection, generation: number): void {
    const onReady = (): void => {
      if (!this.isActive(generation) || this.connection !== connection) return;
      this.handleConnectionReady(connection, 'connection-ready');
    };

    const onDisconnected = (
      _oldState: VoiceConnectionState,
      newState: VoiceConnectionState,
    ): void => {
      if (!this.isActive(generation) || this.connection !== connection) return;
      const closeCode = 'closeCode' in newState ? newState.closeCode : undefined;
      if (typeof closeCode === 'number' && isFatalCloseCode(closeCode)) {
        this.markFatal(
          'voice-close-code',
          `Voice connection closed with fatal code ${closeCode}; not retrying.`,
        );
        return;
      }
      this.logger.warn(
        { closeCode, reason: 'voice-disconnected' },
        'Voice connection disconnected; scheduling reconnect',
      );
      this.scheduleRetry('voice-disconnected');
    };

    const onDestroyed = (): void => {
      if (!this.isActive(generation) || this.connection !== connection) return;
      this.logger.warn({ reason: 'voice-destroyed' }, 'Voice connection destroyed; scheduling reconnect');
      this.scheduleRetry('voice-destroyed');
    };

    const onError = (error: Error): void => {
      if (!this.isActive(generation) || this.connection !== connection) return;
      this.logger.warn(
        { error: describeError(error), reason: 'voice-error' },
        'Voice connection error; scheduling reconnect',
      );
      this.scheduleRetry('voice-error');
    };

    connection.on(VoiceConnectionStatus.Ready, onReady);
    connection.on(VoiceConnectionStatus.Disconnected, onDisconnected);
    connection.on(VoiceConnectionStatus.Destroyed, onDestroyed);
    connection.on('error', onError);

    this.connectionCleanups.set(connection, [
      () => connection.off(VoiceConnectionStatus.Ready, onReady),
      () => connection.off(VoiceConnectionStatus.Disconnected, onDisconnected),
      () => connection.off(VoiceConnectionStatus.Destroyed, onDestroyed),
      () => connection.off('error', onError),
    ]);
  }

  /**
   * Handles a connection that is (or has become) Ready.
   */
  private handleConnectionReady(connection: VoiceConnection, reason: string): void {
    if (this.stopped || this.currentStatus === 'fatal') return;
    if (this.connection !== connection) return;

    this.currentStatus = 'connected';
    this.hasEverConnected = true;
    this.clearRetryTimer();
    this.ensurePlayer();
    this.scheduleStableReset();

    this.logger.info({ reason, voiceChannelId: this.config.voiceChannelId }, 'Voice connection ready');
  }

  /**
   * Creates the keep-alive player/resource when enabled and keeps it playing.
   * Audio playback is independent of self-deafen so it still transmits.
   */
  private ensurePlayer(): void {
    if (!this.config.keepAlive.enabled) return;
    const connection = this.connection;
    if (connection === null || connection.state.status !== VoiceConnectionStatus.Ready) return;

    if (this.player === null) {
      const player = createAudioPlayer({
        behaviors: { noSubscriber: NoSubscriberBehavior.Play },
      });

      player.on('error', (error) => {
        if (this.player !== player || this.stopped) return;
        this.logger.warn(
          { error: describeError(error) },
          'Keep-alive audio player error; restarting silence',
        );
        this.startSilence(player);
      });

      player.on(AudioPlayerStatus.Idle, () => {
        if (this.player !== player || this.stopped) return;
        const active = this.connection;
        if (active === null || active.state.status !== VoiceConnectionStatus.Ready) return;
        this.logger.debug('Keep-alive player became idle; restarting silence');
        this.startSilence(player);
      });

      this.player = player;
    }

    const player = this.player;
    const subscription = 'subscription' in connection.state ? connection.state.subscription : undefined;
    if (subscription?.player !== player) {
      connection.subscribe(player);
    }

    this.startSilence(player);
  }

  /**
   * Starts a fresh infinite silence resource on the player if it is not already
   * playing/buffering.
   */
  private startSilence(player: AudioPlayer): void {
    if (this.stopped || this.player !== player || !this.config.keepAlive.enabled) return;
    const connection = this.connection;
    if (connection === null || connection.state.status !== VoiceConnectionStatus.Ready) return;

    const { status } = player.state;
    if (status === AudioPlayerStatus.Playing || status === AudioPlayerStatus.Buffering) return;

    try {
      const resource = createAudioResource(new SilenceStream(), {
        inputType: StreamType.Opus,
        silencePaddingFrames: 0,
      });
      player.play(resource);
      this.logger.debug('Keep-alive silence playback started');
    } catch (error) {
      this.logger.warn(
        { error: describeError(error) },
        'Unable to start keep-alive silence; will retry',
      );
    }
  }

  /**
   * Starts the watchdog interval.
   */
  private startWatchdog(): void {
    if (this.watchdogTimer !== null || this.stopped || this.currentStatus === 'fatal') return;
    this.watchdogTimer = setInterval(() => this.watchdogTick(), this.config.watchdogIntervalMs);
  }

  /**
   * Verifies connection + cached member voice state without REST calls.
   */
  private watchdogTick(): void {
    if (this.stopped || this.currentStatus === 'fatal') return;

    if (this.currentStatus === 'connecting' || this.inFlight !== null) {
      this.logger.debug({ status: this.currentStatus }, 'Watchdog: connection attempt in progress');
      return;
    }

    if (this.connection === null || this.connection.state.status !== VoiceConnectionStatus.Ready) {
      this.logger.debug({ status: this.connection?.state.status }, 'Watchdog: voice connection not ready');
      this.scheduleRetry('watchdog-connection-not-ready');
      return;
    }

    const guild = this.client.guilds.cache.get(this.config.guildId);
    const memberChannelId = guild?.members.me?.voice?.channelId ?? null;
    if (memberChannelId !== this.config.voiceChannelId) {
      this.logger.debug(
        { memberChannelId, voiceChannelId: this.config.voiceChannelId },
        'Watchdog: bot is not in the target voice channel',
      );
      this.scheduleRetry('watchdog-not-in-channel');
      return;
    }

    this.logger.debug('Watchdog: voice connection healthy');
  }

  /**
   * Returns true when the connection is Ready and the cached member state (if
   * available) points at the target channel.
   */
  private isConnectedToTarget(): boolean {
    const connection = this.connection;
    if (connection === null || connection.state.status !== VoiceConnectionStatus.Ready) return false;
    if (connection.joinConfig.channelId !== this.config.voiceChannelId) return false;

    const guild = this.client.guilds.cache.get(this.config.guildId);
    const memberChannelId = guild?.members.me?.voice?.channelId;
    if (memberChannelId === undefined) return true;
    return memberChannelId === this.config.voiceChannelId;
  }

  /**
   * Schedules a reconnect using the configured backoff.
   * Only one retry timer can be pending.
   */
  private scheduleRetry(reason: string): void {
    if (this.stopped || this.currentStatus === 'fatal') return;
    if (this.retryTimer !== null) {
      this.logger.debug({ reason }, 'Voice retry already scheduled');
      return;
    }

    const step = this.backoff.next();
    if (step === null) {
      this.markFatal(
        'retries-exhausted',
        `Voice reconnect attempts exhausted after ${this.backoff.attempt} attempt(s). ` +
          'Increase reconnect.max_attempts or fix the underlying issue.',
      );
      return;
    }

    this.currentStatus = 'reconnecting';
    this.logger.warn(
      { reason, attempt: step.attempt, delayMs: step.delayMs },
      'Scheduling voice reconnect',
    );

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.stopped || this.currentStatus === 'fatal') return;
      void this.ensureConnected(`retry:${reason}`);
    }, step.delayMs);
  }

  /**
   * Schedules a backoff reset once the connection has been stable long enough.
   */
  private scheduleStableReset(): void {
    this.clearStableTimer();
    this.stableTimer = setTimeout(() => {
      this.stableTimer = null;
      if (this.stopped || this.currentStatus === 'fatal') return;
      if (this.connection === null || this.connection.state.status !== VoiceConnectionStatus.Ready) {
        return;
      }
      this.backoff.reset();
      this.logger.debug({ stableResetMs: this.config.reconnect.stableResetMs }, 'Voice backoff reset');
    }, this.config.reconnect.stableResetMs);
  }

  /**
   * Transitions the keeper into its terminal fatal state.
   */
  private markFatal(reason: string, message: string): void {
    if (this.currentStatus === 'fatal' || this.stopped) return;
    this.currentStatus = 'fatal';
    this.clearWatchdog();
    this.clearRetryTimer();
    this.clearStableTimer();
    this.teardownConnection();
    this.logger.error({ reason }, message);

    try {
      this.onFatal?.(reason);
    } catch (error) {
      this.logger.debug({ error: describeError(error) }, 'onFatal hook threw');
    }
  }

  /**
   * Detaches listeners and destroys the current connection (if any).
   * The reusable AudioPlayer is stopped but kept for the next connection.
   */
  private teardownConnection(): void {
    const connection = this.connection;
    this.connection = null;

    if (connection !== null) {
      this.runConnectionCleanups(connection);
      try {
        connection.destroy();
      } catch (error) {
        this.logger.debug({ error: describeError(error) }, 'Error destroying voice connection');
      }
    }

    if (this.player !== null) {
      try {
        this.player.stop(true);
      } catch (error) {
        this.logger.debug({ error: describeError(error) }, 'Error stopping keep-alive player');
      }
    }
  }

  /**
   * Destroys a specific connection that is no longer tracked as current.
   */
  private destroyConnection(connection: VoiceConnection): void {
    if (this.connection === connection) {
      this.connection = null;
    }
    this.runConnectionCleanups(connection);
    try {
      connection.destroy();
    } catch (error) {
      this.logger.debug({ error: describeError(error) }, 'Error destroying stale voice connection');
    }
  }

  /**
   * Runs and clears all registered listeners for a connection.
   */
  private runConnectionCleanups(connection: VoiceConnection): void {
    const cleanups = this.connectionCleanups.get(connection);
    if (cleanups === undefined) return;
    this.connectionCleanups.delete(connection);
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        // Listener removal must never throw during teardown.
      }
    }
  }

  /**
   * Returns true when a captured attempt generation is still current.
   */
  private isActive(generation: number): boolean {
    return !this.stopped && this.currentStatus !== 'fatal' && generation === this.generation;
  }

  /** Clears the watchdog timer. */
  private clearWatchdog(): void {
    if (this.watchdogTimer === null) return;
    clearInterval(this.watchdogTimer);
    this.watchdogTimer = null;
  }

  /** Clears a pending retry timer. */
  private clearRetryTimer(): void {
    if (this.retryTimer === null) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  /** Clears a pending stable-reset timer. */
  private clearStableTimer(): void {
    if (this.stableTimer === null) return;
    clearTimeout(this.stableTimer);
    this.stableTimer = null;
  }
}
