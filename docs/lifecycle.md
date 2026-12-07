# Vòng đời runtime

Tài liệu này mô tả vòng đời chạy thực tế của FillRoomDisc dựa trên `src/index.ts`, `src/bot/BotInstance.ts`, `src/bot/VoiceKeeper.ts`, `src/backoff.ts`.

## Tổng quan trạng thái

Có 2 lớp trạng thái:

- **BotStatus** (`BotInstance`): `idle` | `connecting` | `connected` | `reconnecting` | `fatal` | `stopped`
- **VoiceKeeperStatus** (`VoiceKeeper`): `idle` | `connecting` | `connected` | `reconnecting` | `fatal`

`BotInstance.getStatus()` là trạng thái tổng hợp:
- nếu bot đã `stopped`/`fatal` → trả về trạng thái đó;
- nếu `VoiceKeeper` fatal → bot fatal;
- nếu gateway client đã ready: trả `connected` khi voice connected, ngược lại `reconnecting`;
- nếu chưa ready: giữ `connecting/reconnecting/idle` tương ứng.

## 1) Startup process

```mermaid
flowchart TD
    A["Start process\n(node dist/index.js / tsx src/index.ts)"] --> B["dotenv.config()\nload .env (không override env thật)"]
    B --> C["parse CLI args"]
    C --> D{"--help/--check-config/--dry-run?"}
    D -- Yes --> E["runCli() và exit\n(không connect Discord)"]
    D -- No --> F["loadConfig()"]
    F --> G{"ConfigError?"}
    G -- Yes --> H["In lỗi validation + exit 1"]
    G -- No --> I["Tạo root logger\nlevel = --log-level ?? LOG_LEVEL ?? info"]
    I --> J["Tạo BotInstance cho từng bot\n(child logger + bot log_level)"]
    J --> K["Promise.allSettled(start tất cả bot)"]
    K --> L["Log startup summary"]
    L --> M{"Tất cả bot fatal?"}
    M -- Yes --> N["Log error + shutdown(all-bots-fatal, exit 1)"]
    M -- No --> O["Cài SIGINT/SIGTERM + unhandledRejection/uncaughtException handlers\nProcess ở trạng thái chạy"]
```

Log quan trọng khi startup:
- `Starting FillRoomDisc voice runtime` (`botCount`, `configPath`)
- `Bot start summary` (mỗi bot)
- `Startup complete` (`total`, `aliveCount`, `fatalCount`)
- Nếu tất cả fatal: `All configured bots are in a fatal state; exiting so a supervisor can restart or alert`

## 2) Vòng đời per-bot (supervisor)

`BotInstance` chạy một supervisor loop cho riêng bot đó.

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> connecting: start()
    connecting --> connected: login ok + client ready
    connecting --> reconnecting: login lỗi tạm thời (đợi backoff)
    reconnecting --> connecting: recreate client / retry
    connected --> reconnecting: gateway invalidated/disconnect tạm thời
    connecting --> fatal: login fatal / retries exhausted
    reconnecting --> fatal: retries exhausted / voice fatal
    connected --> fatal: voice fatal / close code fatal / channel deleted
    connected --> stopped: stop()
    connecting --> stopped: stop()
    reconnecting --> stopped: stop()
    fatal --> [*]
    stopped --> [*]
```

### Login / gateway flow

1. Tạo `discord.js.Client` mới với intents tối thiểu: `Guilds`, `GuildVoiceStates`.
2. Gắn handlers: `ClientReady`, `Error`, `ShardError`, `ShardDisconnect`, `ShardReady/Resume`, `Invalidated`, `VoiceStateUpdate`, `ChannelDelete`, `GuildUnavailable`.
3. Gọi `client.login(token)`.
4. Nếu login lỗi:
   - **Fatal login error** (TokenInvalid/TokenMissing/DisallowedIntents, HTTP 401/403, close code 4004/4014, có xét cause chain) → bot fatal, không retry.
   - **Lỗi tạm thời** → log warn, tính backoff, sleep rồi thử lại.
5. Khi ready:
   - reset login backoff
   - tạo `VoiceKeeper` (nếu chưa có) và gọi `start()`
   - nếu keeper đã tồn tại (sau resume/recreate path phù hợp), gọi `ensureConnected('gateway-ready')`.
6. Khi session invalidated / cần recreate client:
   - teardown voice keeper + destroy client
   - backoff rồi tạo client mới.

Log tiêu biểu:
- `Discord client ready`
- `Discord login successful; bot is online`
- `Discord gateway connected`
- `Login failed; retrying with backoff`
- `Gateway session invalidated; client will be recreated`
- `Recreating Discord client with backoff`
- `Gateway shard resumed; ensuring voice connection`
- `Gateway shard disconnected; waiting for discord.js to reconnect`

## 3) Vòng đời voice (VoiceKeeper)

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> connecting: start()/ensureConnected()
    connecting --> connected: joinVoiceChannel + Ready
    connecting --> reconnecting: lỗi tạm thời / timeout / missing permission
    connected --> reconnecting: disconnected/destroyed/error/watchdog lệch trạng thái
    reconnecting --> connecting: retry timer chạy
    connecting --> fatal: channel missing/wrong type / fatal close code / retries exhausted
    reconnecting --> fatal: channel missing/wrong type / fatal close code / retries exhausted
    connected --> idle: stop()
    reconnecting --> idle: stop()
    connecting --> idle: stop()
    fatal --> [*]
```

### Các bước connect

1. `start()` gọi `startWatchdog()` và `ensureConnected('start')`.
2. Nếu đã có attempt đang chạy (`inFlight`) → bỏ qua attempt mới (log debug).
3. Nếu đã connected đúng target channel → đảm bảo player keep-alive rồi return.
4. Resolve guild:
   - lấy từ cache `client.guilds.cache`
   - nếu không có thì `fetch(guildId)`
   - lỗi resolve → warn + schedule retry.
5. Resolve channel:
   - lấy từ cache hoặc `guild.channels.fetch`
   - nếu unknown channel (REST 10003 / 404) hoặc null → **fatal**
   - nếu không phải `ChannelType.GuildVoice` → **fatal**
   - lỗi fetch tạm thời → warn + schedule retry.
6. Check permissions (khi có member data):
   - cần `ViewChannel` + `Connect`
   - thiếu quyền → log error + schedule retry (không fatal, vì admin có thể sửa quyền lúc bot đang chạy)
   - nếu không resolve được member (`fetchMe` lỗi) → bỏ qua check (debug) và tiếp tục.
7. Teardown connection cũ (nếu có), rồi `joinVoiceChannel()` với:
   - `selfMute/selfDeaf` theo config
   - `group = client.user?.id ?? bot name`
8. Đợi `entersState(..., Ready, 20_000ms)`.
9. Khi Ready: set connected, clear retry timer, start keep-alive player, schedule stable-reset timer.

Log tiêu biểu:
- `Connecting to voice channel`
- `Voice connection attempt already in progress`
- `Already connected to the target voice channel`
- `Voice connection did not become ready within 20000ms`
- `Voice connection ready`
- `Unable to resolve guild; will retry`
- `Unable to fetch voice channel; will retry`
- `Missing voice permissions (...). Grant them to the bot; will retry.`

## 4) Trigger reconnect / re-ensure

| Trigger | Nguồn | Hành vi |
|---|---|---|
| Voice `Disconnected` | Voice connection state | Lên lịch retry (trừ close code fatal) |
| Voice `Destroyed` | Voice connection state | Lên lịch retry |
| Voice `error` event | Voice connection | Lên lịch retry |
| Watchdog thấy connection không Ready | Watchdog | Lên lịch retry |
| Watchdog thấy bot không ở target channel | Watchdog (cache member voice) | Lên lịch retry |
| Gateway shard ready/resume | BotInstance | `ensureConnected('gateway-resume')` |
| Client ready sau login | BotInstance | `start()` / `ensureConnected('gateway-ready')` |
| `voiceStateUpdate` của chính bot rời/đổi kênh | BotInstance | `ensureConnected('voice-state-changed')` |
| Join failed / ready timeout / fetch lỗi tạm thời | VoiceKeeper | Lên lịch retry |

## 5) Watchdog

- Interval: `watchdog_interval_ms` (default 15000ms).
- Chạy trong `VoiceKeeper.startWatchdog()` sau khi `start()`.
- Mỗi tick:
  1. Nếu đang `connecting` hoặc có `inFlight` → log debug, không làm gì.
  2. Nếu connection null hoặc chưa `Ready` → `scheduleRetry('watchdog-connection-not-ready')`.
  3. Lấy guild từ cache và đọc `guild.members.me?.voice?.channelId`.
  4. Nếu channelId khác target → `scheduleRetry('watchdog-not-in-channel')`.
  5. Nếu đúng → log debug `Watchdog: voice connection healthy`.

Watchdog không gọi REST polling thêm; nó dựa trên trạng thái connection và cache Discord.js.

## 6) Backoff (login và voice)

### Công thức

`Backoff` dùng chung cho login retry (`BotInstance`) và voice retry (`VoiceKeeper`), với cùng config `reconnect` của bot.

- `maxAttempts = 0` nghĩa là **không giới hạn**.
- Mỗi lần `next()`:
  - nếu đã chạm giới hạn (`maxAttempts > 0` và consumedAttempts >= maxAttempts) → trả `null`
  - `attempt = consumedAttempts + 1`
  - `raw = min(maxDelayMs, baseDelayMs * 2^(attempt-1))`
  - `jittered = raw + raw * jitterRatio * (random * 2 - 1)` (jitter mặc định +/-20%)
  - `delayMs = clamp(round(jittered), 0, maxDelayMs)`

### Reset

- `reset()` đặt lại `consumedAttempts = 0`.
- Voice backoff reset khi connection đã Ready ổn định trong `stable_reset_ms` (default 60000ms).
- Login backoff reset khi login/ready thành công.

### Bảng mẫu (default: base 1000ms, max 60000ms, jitter +/-20%)

| Attempt | Raw (ms) | Delay min (ms) | Delay max (ms) |
|---:|---:|---:|---:|
| 1 | 1000 | 800 | 1200 |
| 2 | 2000 | 1600 | 2400 |
| 3 | 4000 | 3200 | 4800 |
| 4 | 8000 | 6400 | 9600 |
| 5 | 16000 | 12800 | 19200 |
| 6 | 32000 | 25600 | 38400 |
| 7 | 60000 (capped) | 48000 | 60000 |
| 8+ | 60000 (capped) | 48000 | 60000 |

> `max_attempts=0` => không bao giờ trả `null` vì hết lượt (chỉ dừng khi thành công/fatal/stop).

## 7) Keep-alive audio

- Bật mặc định (`keep_alive.enabled: true`).
- Khi connection Ready, `VoiceKeeper` tạo `AudioPlayer` với `NoSubscriberBehavior.Play`.
- Mỗi lần cần phát: tạo `AudioResource` từ `SilenceStream` với `inputType = StreamType.Opus`.
- `SilenceStream` phát frame Opus silence 3 byte `F8 FF FE` mỗi 20ms, có backpressure (không schedule frame mới khi buffer đầy).
- Nếu player `error` hoặc `Idle` trong lúc vẫn còn kết nối Ready, keeper restart silence.
- Nếu `keep_alive.enabled` là `false`: không tạo player, không phát silence; bot vẫn join/reconnect nhờ cơ chế voice/watchdog.
- Keep-alive truyền âm thanh silence, nên **không phụ thuộc self-deaf** để “giữ trạng thái phát”.

Log tiêu biểu:
- `Keep-alive audio player error; restarting silence`
- `Keep-alive player became idle; restarting silence`
- `Keep-alive silence playback started`
- `Unable to start keep-alive silence; will retry`

## 8) Điều kiện fatal

### Login/gateway fatal (per bot)

| Điều kiện | Nguồn nhận diện | Hành vi |
|---|---|---|
| `TokenInvalid` / `TokenMissing` / `DisallowedIntents` | `errors.isFatalLoginError()` | Bot fatal, không retry |
| HTTP 401/403 | `status/statusCode/httpStatus/code` | Bot fatal |
| Gateway close code 4004/4014 | `closeCode/code` | Bot fatal |
| Fatal close codes nói chung: 4003,4004,4010,4011,4012,4013,4014 | `isFatalCloseCode()` / shard disconnect check | Bot fatal |

### Voice/config/channel fatal (per bot)

| Điều kiện | Hành vi |
|---|---|
| Channel không tồn tại (`Unknown Channel` 10003 / 404, hoặc channel null) | `markFatal('channel-missing', ...)` |
| Channel không phải `GuildVoice` | `markFatal('channel-not-voice', ...)` |
| Voice close code fatal | `markFatal('voice-close-code', ...)` |
| Reconnect/login retries exhausted (`max_attempts > 0` và đã hết) | `markFatal('retries-exhausted'/'login-retries'/'session-invalidated-retries', ...)` |
| Target channel bị xóa (`ChannelDelete`) | BotInstance mark fatal `channel-deleted` |

### Process-level fatal

| Điều kiện | Hành vi |
|---|---|
| Tất cả bot fatal sau startup | Log error, shutdown `all-bots-fatal`, exit 1 |
| `unhandledRejection` | Log fatal, shutdown `unhandledRejection`, exit 1 |
| `uncaughtException` | Log fatal, shutdown `uncaughtException`, exit 1 |

## 9) Graceful shutdown

- Signal `SIGINT`/`SIGTERM`:
  - log `Received shutdown signal`
  - `Shutting down` (reason = signal, exitCode = 0)
  - stop tất cả bot (`Promise.allSettled`)
  - chờ tối đa 10 giây (`SHUTDOWN_TIMEOUT_MS = 10_000`) rồi kết thúc
  - log `Shutdown complete` và `process.exit(0)`
- `stop()` của BotInstance/VoiceKeeper là idempotent: clear timer, stop audio, destroy voice connection, destroy Discord client.

## 10) Ví dụ timeline 24/7 (minh họa)

```text
T+00:00  Process start -> load config -> start 2 bots
T+00:02  lobby-bot login OK -> join voice -> Voice connection ready
T+00:03  afk-bot login OK -> join voice -> Voice connection ready
T+00:10  watchdog (15s) thấy cả 2 bot healthy
T+01:42  Discord gateway rung nhẹ -> afk-bot voice Disconnected
T+01:42  afk-bot schedule reconnect attempt=1 delay~1000ms
T+01:43  afk-bot rejoin thành công -> Voice connection ready
T+02:43  afk-bot ổn định > 60s -> backoff reset
T+05:10  lobby-bot bị moderator kéo khỏi channel (voiceStateUpdate)
T+05:10  BotInstance nhận thấy bot không còn ở target channel -> ensureConnected
T+05:11  lobby-bot rejoin + selfMute/selfDeaf được áp dụng lại
T+09:00  Admin đổi quyền nhầm (thiếu Connect) -> reconnect fail, log missing permissions
T+09:05  Admin cấp lại quyền -> retry tiếp theo join thành công
...      Process tiếp tục chạy; log là nguồn theo dõi trạng thái
```

## Ghi chú vận hành

- Không có HTTP health-check endpoint; để giám sát tự động, hãy dựa vào process liveness và/hoặc log aggregator.
- Nếu sửa config, cần restart process.
- Nếu bot thường xuyên disconnect, kiểm tra mạng/Discord region/quyền channel và xem log `reason`/`closeCode`/`error`.