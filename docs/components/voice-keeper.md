# Voice keeper (`src/bot/VoiceKeeper.ts`)

## 1. Mục đích

`src/bot/VoiceKeeper.ts` chịu trách nhiệm giữ **một bot** trong đúng voice channel đã cấu hình trong thời gian dài. Nó là lớp trung gian giữa một `discord.js.Client` đã đăng nhập và `@discordjs/voice`:

- resolve guild/channel mục tiêu và kiểm tra channel có phải `ChannelType.GuildVoice`;
- join voice với `selfMute`/`selfDeaf` theo config;
- phát hiện disconnect/destroy/error và reconnect bằng exponential backoff;
- chạy watchdog định kỳ dựa trên trạng thái connection và cache voice state (không polling REST);
- giữ phiên voice “active” bằng Opus silence stream khi `keep_alive.enabled: true`;
- chuyển sang trạng thái `fatal` khi gặp lỗi vĩnh viễn (channel sai/không tồn tại, close code fatal, hết lượt retry).

`VoiceKeeper` **không** đăng nhập Discord, không đọc token, không quản lý vòng đời gateway. Nó chỉ được tạo sau khi gateway client đã ready, và do `BotInstance` sở hữu.

## 2. Vị trí & phụ thuộc

- **Đường dẫn:** `src/bot/VoiceKeeper.ts`
- **Import nội bộ:**
  - `../backoff.js` — `Backoff` cho reconnect voice.
  - `../config.js` — type `ResolvedBotConfig`.
  - `../logger.js` — type `Logger`.
  - `./errors.js` — `describeError`, `isFatalCloseCode`.
  - `./silence.js` — `SilenceStream`.
- **Phụ thuộc ngoài:**
  - `@discordjs/voice` — `AudioPlayerStatus`, `NoSubscriberBehavior`, `StreamType`, `VoiceConnectionStatus`, `createAudioPlayer`, `createAudioResource`, `entersState`, `joinVoiceChannel`; type `AudioPlayer`, `VoiceConnection`, `VoiceConnectionState`.
  - `discord.js` — `ChannelType`, `PermissionFlagsBits`; type `Client`, `Guild`, `GuildBasedChannel`, `VoiceChannel`.
- **Được dùng bởi:** `src/bot/BotInstance.ts` (tạo, start, ensureConnected, stop, đọc `status`, gán `onFatal`).
- **Không được dùng bởi:** `src/index.ts`, `src/cli.ts`, `src/config.ts` (các module này không trực tiếp chạm voice).
- **Tài liệu liên quan:** [`./bot-instance.md`](./bot-instance.md), [`./silence.md`](./silence.md), [`./backoff.md`](./backoff.md), [`./errors.md`](./errors.md), [`../lifecycle.md`](../lifecycle.md), [`../configuration.md`](../configuration.md).

## 3. API công khai

```ts
export type VoiceKeeperStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'fatal';

export class VoiceKeeper {
  /** Optional additive hook: called when the keeper can no longer retry. */
  onFatal?: (reason: string) => void;

  constructor(client: Client, config: ResolvedBotConfig, logger: Logger);

  /** Current lifecycle state. */
  get status(): VoiceKeeperStatus;

  /** Starts the watchdog and performs the first connection attempt. */
  async start(): Promise<void>;

  /** Idempotently ensures the bot is connected to the target channel. */
  async ensureConnected(reason: string): Promise<void>;

  /** Stops the keeper and tears down timers/connection/player. */
  async stop(): Promise<void>;
}
```

| Symbol | Tham số | Trả về / Throws | Ghi chú |
| --- | --- | --- | --- |
| `VoiceKeeperStatus` | — | union 5 trạng thái | Không có `stopped`; `stop()` đưa về `idle`. |
| `new VoiceKeeper(client, config, logger)` | `client`: client đã login; `config`: `ResolvedBotConfig`; `logger`: child logger đã bind bot/guild/channel | instance | Khởi tạo `Backoff` từ `config.reconnect`. Có thể throw `Error` nếu các giá trị reconnect không hợp lệ, nhưng config loader đã validate nên thực tế không xảy ra. |
| `onFatal` | `(reason: string) => void` (optional) | — | **Additive extension** do `BotInstance` gán. Được gọi đồng bộ trong `markFatal()`. Nếu hook throw, lỗi bị nuốt và log debug. |
| `status` (getter) | — | `VoiceKeeperStatus` | Đọc trạng thái hiện tại. |
| `start()` | — | `Promise<void>` | Không reject. Nếu stopped/fatal thì no-op; nếu không, start watchdog và gọi `ensureConnected('start')`. Resolve sau khi attempt đầu tiên xong **hoặc** sau khi retry đã được schedule, không chờ hết retry. |
| `ensureConnected(reason)` | `reason: string` | `Promise<void>` | Chia sẻ một in-flight attempt giữa các caller. Nếu đã connected đúng target thì no-op (vẫn đảm bảo player). Lỗi bất ngờ được catch, log warn và schedule retry; không reject trong luồng bình thường. |
| `stop()` | — | `Promise<void>` | Idempotent. Clear watchdog/retry/stable timer, tăng generation, teardown connection, stop player, đặt status `idle`. |

Hằng số/hàm nội bộ (không export):

- `VOICE_READY_TIMEOUT_MS = 20_000` — thời gian tối đa chờ `VoiceConnectionStatus.Ready`.
- `numericField(error, field)` — đọc số từ `unknown` (chấp nhận string số).
- `isUnknownChannelError(error)` — nhận diện REST `Unknown Channel` (`code === 10003` hoặc `status === 404`).

## 4. Hành vi chi tiết

### 4.1. Trạng thái

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> connecting: start()/ensureConnected()
    idle --> reconnecting: start() sau khi đã từng connected
    connecting --> connected: VoiceConnection Ready
    reconnecting --> connected: VoiceConnection Ready
    connected --> reconnecting: disconnect/destroy/error/watchdog lệch
    connecting --> reconnecting: scheduleRetry()
    reconnecting --> reconnecting: scheduleRetry()
    connecting --> fatal: channel sai/không tồn tại, close code fatal, hết retry
    reconnecting --> fatal: channel sai/không tồn tại, close code fatal, hết retry
    connected --> fatal: close code fatal
    connecting --> idle: stop()
    reconnecting --> idle: stop()
    connected --> idle: stop()
    fatal --> [*]
```

- `idle`: chưa start hoặc đã stop.
- `connecting`: attempt đầu tiên đang chạy (chưa từng connected).
- `reconnecting`: đang chờ retry hoặc attempt sau khi đã từng connected.
- `connected`: connection đang `Ready` và player keep-alive (nếu bật) đã được đảm bảo.
- `fatal`: terminal; không tự retry nữa. `BotInstance` đọc trạng thái này để đánh dấu cả bot fatal.

### 4.2. `start()` và `ensureConnected()`

`start()`:

1. Nếu `stopped` hoặc status `fatal` → return.
2. Gọi `startWatchdog()` (idempotent; chỉ tạo một interval).
3. `await this.ensureConnected('start')`.

`ensureConnected(reason)`:

1. Nếu `stopped` hoặc status `fatal` → return.
2. Nếu đã có `inFlight` → log debug `Voice connection attempt already in progress` và trả lại chính promise đó. Mọi caller đồng thời chia sẻ một attempt.
3. Tăng `generation` và tạo một attempt:
   - `connect(generation, reason)`;
   - `.catch(...)`: nếu generation còn active, log warn `Voice connection attempt failed unexpectedly` và `scheduleRetry(\`error:${reason}\`)`;
   - `.finally(...)`: chỉ clear `inFlight` nếu nó vẫn trỏ tới attempt này.
4. Gán `inFlight = attempt` và return attempt.

Nhờ `generation`, callback đến muộn từ attempt cũ không thể “hồi sinh” keeper sau `stop()` hoặc sau một attempt mới hơn.

### 4.3. Một attempt kết nối (`connect`)

1. **Kiểm tra active** theo generation. Nếu không còn active → return.
2. **Đã connected đúng target?** Nếu `isConnectedToTarget()` trả `true`:
   - đặt status `connected`;
   - log debug `Already connected to the target voice channel`;
   - gọi `ensurePlayer()` (đảm bảo keep-alive) và return.
3. **Đặt status**: `hasEverConnected ? 'reconnecting' : 'connecting'`.
4. **Log** `Connecting to voice channel` với `{ reason, guildId, voiceChannelId }`.
5. **Resolve guild**:
   - ưu tiên `client.guilds.cache.get(config.guildId)`;
   - nếu không có, `await client.guilds.fetch(config.guildId)`;
   - fetch lỗi khi vẫn active → log warn `Unable to resolve guild; will retry`, `scheduleRetry('guild-unavailable')`, return `null`.
6. **Resolve channel**:
   - lấy từ `guild.channels.cache` hoặc `await guild.channels.fetch(config.voiceChannelId)`;
   - lỗi `Unknown Channel` (`10003`/HTTP `404`) → `markFatal('channel-missing', ...)` với message `Voice channel <id> does not exist (Unknown Channel). Fix voice_channel in the config.`;
   - channel `null`/`undefined` → `markFatal('channel-missing', ...)` với message `Voice channel <id> was not found. Fix voice_channel in the config.`;
   - `channel.type !== ChannelType.GuildVoice` → `markFatal('channel-not-voice', ...)` và nêu rõ `voice_channel must point to a ChannelType.GuildVoice channel.`;
   - lỗi fetch tạm thời khác → log warn `Unable to fetch voice channel; will retry`, `scheduleRetry('channel-fetch-failed')`.
7. **Kiểm tra permission** (`checkPermissions`):
   - lấy `guild.members.me`; nếu `null`, thử `guild.members.fetchMe()`;
   - nếu `fetchMe()` lỗi → log debug `Bot member not resolvable yet; skipping permission check` và tiếp tục (không chặn join);
   - nếu có member, kiểm tra `ViewChannel` và `Connect` bằng `member.permissionsIn(channel)`;
   - thiếu một trong hai → log error `Missing voice permissions (<...>). Grant them to the bot; will retry.`, `scheduleRetry('missing-permissions')`, return `false`;
   - thiếu permission là **retryable**, không fatal, vì operator có thể sửa quyền khi bot đang chạy.
8. **Teardown connection cũ** trước khi tạo connection mới để tránh đăng ký trùng trong `@discordjs/voice`.
9. **Join** bằng `joinVoiceChannel()` với đúng các option:
   - `channelId: config.voiceChannelId`
   - `guildId: config.guildId`
   - `adapterCreator: guild.voiceAdapterCreator`
   - `selfMute: config.isMuted`
   - `selfDeaf: config.isDeaf`
   - `group: client.user?.id ?? config.name`
   - Nếu `joinVoiceChannel` throw → log warn `joinVoiceChannel failed; scheduling retry`, `scheduleRetry(\`join-failed:${reason}\`)`.
10. **Gắn listener** cho connection (mục 4.6), rồi chờ `entersState(connection, VoiceConnectionStatus.Ready, 20_000)`.
    - Nếu stale/không còn active → destroy connection vừa tạo.
    - Nếu timeout khi vẫn là connection hiện hành → log warn `Voice connection did not become ready within 20000ms`, teardown và `scheduleRetry(\`ready-timeout:${reason}\`)`.
11. **Ready** → `handleConnectionReady(connection, 'joined')`.

### 4.4. Xử lý khi connection Ready

`handleConnectionReady(connection, reason)`:

1. Nếu stopped/fatal hoặc connection không còn là connection hiện hành → return.
2. Đặt status `connected`, `hasEverConnected = true`.
3. Clear retry timer đang chờ.
4. `ensurePlayer()` để đảm bảo keep-alive.
5. `scheduleStableReset()` để reset backoff sau `reconnect.stable_reset_ms`.
6. Log info `Voice connection ready` với `{ reason, voiceChannelId }`.

### 4.5. Watchdog

- `startWatchdog()` tạo một `setInterval` với `config.watchdogIntervalMs` (mặc định `15000`). Nếu đã có timer hoặc stopped/fatal thì không tạo thêm.
- Mỗi tick (`watchdogTick()`):
  1. Nếu stopped/fatal → return.
  2. Nếu status đang `connecting` hoặc có `inFlight` → log debug `Watchdog: connection attempt in progress` và return.
  3. Nếu connection `null` hoặc không `Ready` → log debug `Watchdog: voice connection not ready` và `scheduleRetry('watchdog-connection-not-ready')`.
  4. Lấy guild từ cache; đọc `guild.members.me?.voice?.channelId`. Nếu khác `config.voiceChannelId` → log debug `Watchdog: bot is not in the target voice channel` và `scheduleRetry('watchdog-not-in-channel')`.
  5. Nếu mọi thứ khớp → log debug `Watchdog: voice connection healthy`.

Watchdog **không gọi REST**. Nó chỉ đọc trạng thái connection và cache của discord.js, nên không tạo thêm traffic/rate-limit trong chế độ 24/7. Việc resolve guild/channel bằng fetch chỉ xảy ra trong lúc connect.

### 4.6. Connection listeners

Mỗi connection được gắn listener và lưu cleanup trong `WeakMap<VoiceConnection, Array<() => void>>`.

| Event | Điều kiện / hành vi | Log |
| --- | --- | --- |
| `VoiceConnectionStatus.Ready` | Active + đúng connection → `handleConnectionReady(connection, 'connection-ready')` | `Voice connection ready` |
| `VoiceConnectionStatus.Disconnected` | Đọc `closeCode` từ state mới. Nếu `isFatalCloseCode(closeCode)` → `markFatal('voice-close-code', ...)`; ngược lại schedule retry `voice-disconnected` | `Voice connection disconnected; scheduling reconnect` |
| `VoiceConnectionStatus.Destroyed` | Schedule retry `voice-destroyed` | `Voice connection destroyed; scheduling reconnect` |
| `error` | Schedule retry `voice-error` | `Voice connection error; scheduling reconnect` |

Tất cả handler đều kiểm tra `isActive(generation)` **và** `this.connection === connection` trước khi hành động, nên event từ connection cũ bị bỏ qua.

### 4.7. Retry, backoff và stable reset

`scheduleRetry(reason)`:

1. Nếu stopped/fatal → return.
2. Nếu đã có `retryTimer` → log debug `Voice retry already scheduled` và return (chỉ một retry được chờ tại một thời điểm).
3. Gọi `backoff.next()`:
   - `null` (đã đạt `maxAttempts > 0`) → `markFatal('retries-exhausted', ...)` với message `Voice reconnect attempts exhausted after <n> attempt(s). Increase reconnect.max_attempts or fix the underlying issue.`;
   - ngược lại đặt status `reconnecting`.
4. Log warn `Scheduling voice reconnect` với `{ reason, attempt, delayMs }`.
5. `setTimeout` sau `delayMs`; khi chạy, clear timer, kiểm tra lại stopped/fatal, rồi `ensureConnected(\`retry:${reason}\`)`.

`Backoff` được tạo từ `config.reconnect`:

- `baseDelayMs`, `maxDelayMs`, `maxAttempts` lấy trực tiếp từ config;
- jitter mặc định của `Backoff` là `0.2` (±20%), vì config không có field jitter;
- `maxAttempts = 0` nghĩa là retry vô hạn;
- delay được làm tròn integer milliseconds và clamp trong `[0, maxDelayMs]`.

`scheduleStableReset()`:

- clear timer cũ (nếu có), rồi đặt timer `config.reconnect.stableResetMs`;
- khi timer chạy: nếu stopped/fatal hoặc connection không còn `Ready` → không làm gì;
- nếu vẫn Ready → `backoff.reset()` và log debug `Voice backoff reset` với `{ stableResetMs }`.

Nhờ stable reset, một kết nối đã ổn định đủ lâu sẽ quay lại attempt 1 nếu sau đó lại rớt.

### 4.8. Keep-alive player và silence

`ensurePlayer()`:

1. Nếu `config.keepAlive.enabled === false` → return.
2. Nếu connection `null` hoặc không `Ready` → return.
3. Nếu chưa có player:
   - `createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } })`;
   - gắn handler `error`: nếu vẫn là player hiện tại và chưa stopped → log warn `Keep-alive audio player error; restarting silence` và `startSilence(player)`;
   - gắn handler `AudioPlayerStatus.Idle`: nếu vẫn là player hiện tại, chưa stopped và connection còn `Ready` → log debug `Keep-alive player became idle; restarting silence` và `startSilence(player)`;
   - lưu player.
4. Nếu subscription hiện tại không phải player này → `connection.subscribe(player)`.
5. `startSilence(player)`.

`startSilence(player)`:

- Bỏ qua nếu stopped/player không còn current/keep-alive tắt/connection không Ready.
- Bỏ qua nếu player đang `Playing` hoặc `Buffering`.
- Tạo `createAudioResource(new SilenceStream(), { inputType: StreamType.Opus, silencePaddingFrames: 0 })` và `player.play(resource)`.
- Log debug `Keep-alive silence playback started`.
- Nếu lỗi → log warn `Unable to start keep-alive silence; will retry`.

Silence stream phát frame Opus `0xF8 0xFF 0xFE` mỗi 20ms (xem [`./silence.md`](./silence.md)). Việc phát silence **độc lập** với `isMuted`/`isDeaf`: bot có thể self-mute/self-deaf nhưng vẫn truyền silence để giữ phiên voice hoạt động. Khi `keep_alive.enabled: false`, không có player được tạo và không có silence.

### 4.9. `stop()`, teardown và generation

`stop()`:

1. Nếu đã stopped → return (idempotent).
2. Đặt `stopped = true`, tăng `generation` để vô hiệu hoá mọi callback cũ.
3. Clear watchdog/retry/stable timer.
4. Lấy player hiện tại, đặt `this.player = null`, teardown connection.
5. `player.stop(true)` nếu có; lỗi được log debug `Error while stopping keep-alive player`.
6. Đặt status `idle`, log info `Voice keeper stopped`.

`teardownConnection()`:

- detach toàn bộ listener đã đăng ký;
- `connection.destroy()` (lỗi log debug `Error destroying voice connection`);
- `player.stop(true)` (lỗi log debug `Error stopping keep-alive player`).

`destroyConnection(connection)` dùng cho connection stale: nếu nó vẫn là `this.connection` thì clear; detach listener; destroy; lỗi log debug `Error destroying stale voice connection`.

`markFatal(reason, message)`:

1. Idempotent: nếu đã fatal/stopped → return.
2. Đặt status `fatal`; clear tất cả timer; teardown connection.
3. Log error với `{ reason }` và message tương ứng.
4. Gọi `onFatal?.(reason)` nếu có; exception từ hook bị catch và log debug `onFatal hook threw`.

Sau `markFatal`, mọi `isActive(generation)` đều trả `false` (do status `fatal`), nên không có retry hay callback nào có thể kết nối lại.

## 5. Tương tác

| Bên gọi / bị gọi | Cách dùng | Hợp đồng |
| --- | --- | --- |
| `BotInstance` → `VoiceKeeper` | `new VoiceKeeper(client, config, logger)` khi gateway ready lần đầu; gán `onFatal`; gọi `start()` | `BotInstance` đảm bảo client đã login và logger là child logger. |
| `BotInstance` → `VoiceKeeper` | `ensureConnected('gateway-ready')`, `ensureConnected('gateway-resume')`, `ensureConnected('voice-state-changed')` | `VoiceKeeper` tự chịu trách nhiệm chống trùng attempt và retry. |
| `BotInstance` → `VoiceKeeper` | `stop()` khi invalidated/fatal/stop; đọc `status` trong `getStatus()` | `stop()` idempotent; status `fatal` được phản chiếu thành bot fatal. |
| `VoiceKeeper` → `Backoff` | Tạo một instance; `next()` khi retry; `reset()` sau stable reset | Không tự sleep; delay do `setTimeout` của keeper thực hiện. |
| `VoiceKeeper` → `SilenceStream` | Tạo stream mới cho mỗi lần start silence; bọc bằng `createAudioResource(..., { inputType: StreamType.Opus })` | Stream phát frame Opus hợp lệ, backpressure-aware. |
| `VoiceKeeper` → `errors` | `isFatalCloseCode`, `describeError` | Fatal close code → không retry; mọi log lỗi dùng `describeError()`. |
| `VoiceKeeper` → `@discordjs/voice` | `joinVoiceChannel`, `entersState`, `createAudioPlayer`, `createAudioResource`, `connection.subscribe`, `player.play/stop` | Chỉ dùng API voice; không login gateway. |
| `VoiceKeeper` → `discord.js` | `client.guilds.cache/fetch`, `guild.channels.cache/fetch`, `guild.members.me/fetchMe`, `permissionsIn` | Chỉ đọc dữ liệu guild/channel/member; không gửi message. |
| `VoiceKeeper` → `Logger` | Log info/warn/debug/error theo sự kiện | Logger đã có context bot/guild/channel; không log token. |

`VoiceKeeper` không gọi `BotInstance`; chiều phụ thuộc là một chiều. `onFatal` là hook duy nhất để báo ngược trạng thái terminal.

## 6. Trạng thái & lỗi

### 6.1. Fatal do VoiceKeeper

| Reason | Khi nào | Message/log |
| --- | --- | --- |
| `channel-missing` | Channel `null`/không tồn tại, hoặc REST `Unknown Channel` (`10003`/`404`) | `Voice channel <id> was not found. Fix voice_channel in the config.` hoặc `Voice channel <id> does not exist (Unknown Channel). Fix voice_channel in the config.` |
| `channel-not-voice` | Channel tồn tại nhưng `type !== ChannelType.GuildVoice` | `Channel <id> is not a voice channel (type=<type>). voice_channel must point to a ChannelType.GuildVoice channel.` |
| `voice-close-code` | Voice connection `Disconnected` với close code thuộc `FATAL_CLOSE_CODES` | `Voice connection closed with fatal code <code>; not retrying.` |
| `retries-exhausted` | `backoff.next()` trả `null` khi `maxAttempts > 0` | `Voice reconnect attempts exhausted after <n> attempt(s). Increase reconnect.max_attempts or fix the underlying issue.` |

Khi một trong các fatal trên xảy ra, `VoiceKeeper` gọi `onFatal(reason)`; `BotInstance` biến nó thành fatal của bot với reason `voice-fatal`.

Fatal close codes (từ `src/bot/errors.ts`): `4003`, `4004`, `4010`, `4011`, `4012`, `4013`, `4014`.

### 6.2. Retryable / lỗi tạm thời

| Tình huống | Reason trong `scheduleRetry` | Hành vi |
| --- | --- | --- |
| Không fetch được guild | `guild-unavailable` | Log warn, retry theo backoff. |
| Fetch channel lỗi tạm thời (không phải 10003/404) | `channel-fetch-failed` | Log warn, retry. |
| Thiếu `ViewChannel`/`Connect` | `missing-permissions` | Log error, retry; operator có thể cấp quyền. |
| `joinVoiceChannel` throw | `join-failed:<reason>` | Log warn, retry. |
| Không Ready trong 20s | `ready-timeout:<reason>` | Teardown, log warn, retry. |
| Voice `Disconnected` không fatal | `voice-disconnected` | Log warn, retry. |
| Voice `Destroyed` | `voice-destroyed` | Log warn, retry. |
| Voice `error` | `voice-error` | Log warn, retry. |
| Watchdog thấy connection không Ready | `watchdog-connection-not-ready` | Retry. |
| Watchdog thấy bot không ở target channel | `watchdog-not-in-channel` | Retry. |
| Lỗi bất ngờ trong `connect()` | `error:<reason>` | Log warn `Voice connection attempt failed unexpectedly`, retry. |

Các lỗi kết nối được catch bên trong `ensureConnected()`; `start()` và `ensureConnected()` không reject trong luồng bình thường. Nếu `start()` gặp lỗi đồng bộ bất thường, nó vẫn được thiết kế để caller (`BotInstance`) xử lý mà không làm sập supervisor.

### 6.3. Log messages chính

- `Connecting to voice channel`
- `Voice connection attempt already in progress`
- `Already connected to the target voice channel`
- `Voice connection attempt failed unexpectedly`
- `Voice connection did not become ready within 20000ms`
- `Voice connection ready`
- `Voice connection disconnected; scheduling reconnect`
- `Voice connection destroyed; scheduling reconnect`
- `Voice connection error; scheduling reconnect`
- `Scheduling voice reconnect`
- `Voice retry already scheduled`
- `Voice backoff reset`
- `Watchdog: connection attempt in progress`
- `Watchdog: voice connection not ready`
- `Watchdog: bot is not in the target voice channel`
- `Watchdog: voice connection healthy`
- `Voice keeper stopped`
- `Keep-alive audio player error; restarting silence`
- `Keep-alive player became idle; restarting silence`
- `Keep-alive silence playback started`
- `Unable to start keep-alive silence; will retry`
- `onFatal hook threw`

### 6.4. Dọn dẹp

- `stop()` clear toàn bộ timer và destroy connection/player.
- `markFatal()` cũng clear timer và teardown connection trước khi gọi `onFatal`.
- Mọi listener được remove qua cleanup trong `WeakMap`; lỗi remove bị nuốt để teardown không bao giờ throw.
- Generation counter ngăn callback cũ tạo connection mới sau stop/fatal.

## 7. Ghi chú vận hành / bảo mật

- **Quyền tối thiểu:** bot cần `ViewChannel` và `Connect` trên voice channel mục tiêu. Thiếu quyền được retry, không fatal; log error nêu rõ tên quyền thiếu.
- **Chỉ hỗ trợ voice channel thường:** `voice_channel` phải trỏ tới `ChannelType.GuildVoice`. Stage channel hoặc text channel sẽ khiến keeper fatal với `channel-not-voice`.
- **Giới hạn người dùng của channel:** module không kiểm tra user limit trước khi join. Nếu channel đầy, `joinVoiceChannel`/Ready có thể thất bại và keeper sẽ retry theo backoff; operator cần đảm bảo channel còn chỗ.
- **Mute/deaf chỉ áp dụng lúc join:** `isMuted`/`isDeaf` được truyền vào `joinVoiceChannel` (`selfMute`/`selfDeaf`). Không có logic toggle runtime; muốn đổi phải sửa config và restart.
- **Keep-alive độc lập mute/deaf:** silence vẫn được phát khi bot self-mute/self-deaf, miễn `keep_alive.enabled: true`.
- **Không có ffmpeg/native encoder cho silence:** frame `0xF8 0xFF 0xFE` đã là Opus packet hợp lệ. Voice stack vẫn dùng các package provider trong `package.json` (`@snazzah/davey` cho DAVE, `@noble/ciphers` cho xchacha20poly1305, `opusscript` làm Opus fallback), nhưng `VoiceKeeper` không import trực tiếp các package này.
- **Watchdog không REST:** tránh rate limit; chỉ dùng cache. Fetch guild/channel chỉ khi connect.
- **`max_attempts: 0`:** retry vô hạn; đây là mặc định. Với `max_attempts > 0`, keeper fatal khi hết lượt.
- **`stable_reset_ms`:** sau khi connection ổn định đủ lâu, backoff reset; mặc định `60000`.
- **Ready timeout 20s:** connection không Ready trong 20s bị teardown và retry.
- **Không có HTTP/health endpoint:** trạng thái quan sát qua log pino và `BotInstance.getStatus()`.
- **Bảo mật:** `VoiceKeeper` không nhận token, không log token; mọi lỗi đi qua `describeError()` để redact chuỗi giống token.
- **Thay đổi config cần restart:** không có hot reload.

## 8. Kiểm thử & tài liệu liên quan

- **Tests trực tiếp:** hiện không có file test riêng cho `VoiceKeeper` trong `tests/` (repo chỉ có `backoff.test.ts`, `config.test.ts`, `errors.test.ts`, `silence.test.ts`). Các thành phần con được test riêng:
  - `tests/backoff.test.ts` — công thức delay/jitter/maxAttempts/reset.
  - `tests/errors.test.ts` — fatal close code, fatal login error, redaction/`describeError`.
  - `tests/silence.test.ts` — frame Opus, cadence 20ms, backpressure, destroy.
  - `tests/config.test.ts` — giá trị `reconnect`, `keep_alive`, `watchdog_interval_ms` đã resolve.
- **Kiểm thử thủ công an toàn:** `npm run check` hoặc `tsx src/cli.ts --check-config --config config/config.yaml` để xác nhận config; không chạy `npm start`/`npm run dev` và không kết nối Discord trong môi trường không có bot thật.
- **Tài liệu liên quan:** [`../configuration.md`](../configuration.md), [`../lifecycle.md`](../lifecycle.md), [`../architecture.md`](../architecture.md), [`../troubleshooting.md`](../troubleshooting.md), [`../README.md`](../README.md), [`./bot-instance.md`](./bot-instance.md), [`./silence.md`](./silence.md), [`./backoff.md`](./backoff.md), [`./errors.md`](./errors.md), [`./logger.md`](./logger.md), [`./config.md`](./config.md).
