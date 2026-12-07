# Kiến trúc

Tài liệu này mô tả kiến trúc hiện tại của FillRoomDisc dựa trên mã nguồn trong `src/`.

## Tổng quan

FillRoomDisc là một **process Node.js đơn** chạy dài hạn. Process này đọc config YAML, tạo một **Discord client riêng cho mỗi bot**, và giữ mỗi bot ở đúng voice channel mục tiêu bằng vòng lặp reconnect + watchdog.

Không có HTTP server/control plane; quan sát hệ thống thông qua structured logs (pino).

## Mô hình process

- **1 process** (`src/index.ts`) quản lý toàn bộ vòng đời.
- **N bot config** → **N `BotInstance`**.
- Mỗi `BotInstance` sở hữu **1 `discord.js.Client`** và (khi gateway ready) **1 `VoiceKeeper`**.
- Mỗi `VoiceKeeper` sở hữu tối đa **1 `VoiceConnection`** hiện hành và **1 `AudioPlayer`** keep-alive (nếu bật).
- Các bot được start song song (`Promise.allSettled`) và chạy độc lập.

Điều này có nghĩa là lỗi của một bot (token sai, thiếu quyền, channel sai) chỉ làm bot đó fatal, không làm các bot khác chết theo — trừ khi **tất cả** bot đều fatal hoặc process gặp lỗi process-level (`unhandledRejection` / `uncaughtException`).

## Sơ đồ thành phần

```mermaid
flowchart TD
    A[".env / process env"] --> B["dotenv.config()"]
    B --> C["src/index.ts\nruntime entrypoint"]
    D["config/config.yaml\n(YAML)"] --> E["src/config.ts\nloadConfig()"]
    C --> E
    E -->|ResolvedConfig| C

    C --> F["src/logger.ts\ncreateLogger()"]
    F --> G["root pino logger"]
    C --> H1["BotInstance #1"]
    C --> H2["BotInstance #2"]
    C --> HN["BotInstance #N"]

    subgraph PerBot["Mỗi bot (độc lập)"]
      H["BotInstance\nsrc/bot/BotInstance.ts"] --> I["discord.js Client\nGuilds + GuildVoiceStates"]
      H --> J["VoiceKeeper\nsrc/bot/VoiceKeeper.ts"]
      J --> K["Backoff\nsrc/backoff.ts"]
      H --> K
      J --> L["@discordjs/voice\njoinVoiceChannel / VoiceConnection / AudioPlayer"]
      J --> M["SilenceStream\nsrc/bot/silence.ts"]
      J --> N["errors helpers\nsrc/bot/errors.ts"]
      H --> N
    end

    H1 -. same shape .-> PerBot
    H2 -. same shape .-> PerBot
    HN -. same shape .-> PerBot
```

## Trách nhiệm theo module

| Module | File | Trách nhiệm chính | Không làm |
|---|---|---|---|
| Runtime entrypoint | `src/index.ts` | Load `.env`, parse args, load config, tạo logger, start/stop bot, signal & crash handling | Không chứa logic voice/gateway chi tiết |
| CLI | `src/cli.ts` | Parse CLI args, `--check-config`, `--dry-run`, in usage/output masked | Không kết nối Discord |
| Config | `src/config.ts` | Parse YAML, env expansion, validate, merge defaults/global/bot, mask token | Không tự đọc `.env`; không quản lý runtime |
| Logger | `src/logger.ts` | Tạo pino logger, timestamp ISO, redact token paths | Không quyết định business logic |
| Backoff | `src/backoff.ts` | Tính delay exponential + jitter, giới hạn attempts, reset | Không tự sleep/timer |
| BotInstance | `src/bot/BotInstance.ts` | Supervisor loop cho 1 bot: login/retry, recreate client, gắn event, quản lý VoiceKeeper | Không join voice trực tiếp |
| VoiceKeeper | `src/bot/VoiceKeeper.ts` | Resolve guild/channel, check permission, join/rejoin voice, watchdog, keep-alive audio | Không quản lý token/login gateway |
| SilenceStream | `src/bot/silence.ts` | Phát Opus silence frame liên tục, backpressure-aware | Không biết Discord/voice state |
| Error helpers | `src/bot/errors.ts` | Phân loại fatal login/close code, redact secrets, mô tả lỗi an toàn | Không quyết định flow retry |

## Data flow

### 1) Bootstrap/config flow

```mermaid
flowchart LR
    A["CLI args\n--config/--log-level/..."] --> B["parseCliArgs()"]
    C["process.env + .env"] --> D["dotenv.config()"]
    D --> E["loadConfig()"]
    F["YAML file"] --> E
    E --> G["expandEnv() trên mọi string"]
    G --> H["validate + merge\ndefaults -> global -> bot"]
    H --> I["ResolvedConfig\n(bots[])"]
    I --> J["index.ts tạo root logger + child logger per bot"]
    J --> K["new BotInstance(config, logger)"]
```

### 2) Runtime voice flow (mỗi bot)

```mermaid
sequenceDiagram
    participant RT as index.ts
    participant BI as BotInstance
    participant DC as discord.js Client
    participant VK as VoiceKeeper
    participant DG as Discord Gateway/Voice

    RT->>BI: start()
    BI->>DC: new Client(Guilds, GuildVoiceStates)
    BI->>DC: login(token) (retry/backoff nếu transient)
    DC-->>BI: ClientReady / ready
    BI->>VK: new VoiceKeeper(client, config, logger)
    BI->>VK: start()
    VK->>VK: startWatchdog()
    VK->>DG: resolve guild/channel + check permissions
    VK->>DG: joinVoiceChannel(selfMute/selfDeaf)
    DG-->>VK: VoiceConnectionStatus.Ready
    VK->>DG: play Opus silence (nếu keep_alive.enabled)
    VK-->>BI: status connected
```

## Cô lập theo bot và ranh giới lỗi

### Cô lập

- Mỗi bot có config đã resolve riêng (`ResolvedBotConfig`), logger con riêng, `Client` riêng, `Backoff` riêng cho login và cho voice.
- `BotInstance` không chia sẻ `VoiceConnection` hay `AudioPlayer` với bot khác.
- Việc start dùng `Promise.allSettled` nên một bot start thất bại bất thường không hủy bot khác.

### Ranh giới fatal

| Phạm vi | Ví dụ | Hậu quả |
|---|---|---|
| Fatal cho **một bot** | Token invalid/missing, DisallowedIntents, HTTP 401/403 khi login, gateway close code fatal, channel không tồn tại/sai loại/bị xóa, voice retries exhausted | Bot đó `fatal`; các bot khác vẫn chạy |
| Fatal cho **toàn process** | Tất cả bot fatal sau startup; `unhandledRejection`; `uncaughtException` | Process shutdown với exit code 1 (để supervisor restart/alert) |
| Tạm thời (retry) | Lỗi mạng/login tạm thời, guild unavailable, fetch channel lỗi tạm thời, thiếu permission (có thể được sửa live), voice disconnect/destroy/error/timeout, watchdog phát hiện lệch trạng thái | Lên lịch retry bằng backoff |

## Bảo vệ concurrency / race

### BotInstance

- `start()` có `startPromise` để tránh chạy supervisor trùng.
- `supervising` guard ngăn vòng supervisor chạy chồng.
- `settleStart()` chỉ resolve một lần (ready/fatal/timeout 30s).
- Client lifecycle dùng `clientCleanups` (WeakMap) để tháo listener đúng client instance.
- `invalidationSignalled` + promise resolve để chuyển phiên khi session invalidated/recreated.

### VoiceKeeper

- `ensureConnected()` dùng `inFlight` promise: các caller đồng thời chia sẻ cùng một attempt.
- `generation` tăng khi có attempt/stop mới; callback/timer cũ kiểm tra `isActive(generation)` trước khi hành động.
- `connect()` luôn `teardownConnection()` connection cũ trước khi `joinVoiceChannel()` mới để tránh duplicate connection.
- Retry timer chỉ có một (`retryTimer`); nếu đã có timer thì không schedule trùng.
- Stable reset timer chỉ reset backoff khi connection vẫn Ready sau `stable_reset_ms`.
- Watchdog không chạy reconnect logic khi đang connecting hoặc có `inFlight`.

## Dependency và lý do dùng

| Package | Vai trò | Ghi chú |
|---|---|---|
| `discord.js` | Gateway client, REST, cache guild/channel/member/voice state | Chỉ dùng intents không privileged: `Guilds`, `GuildVoiceStates` |
| `@discordjs/voice` | Join voice, `VoiceConnection`, `AudioPlayer`, `AudioResource` | Quản lý vòng đời kết nối voice |
| `@snazzah/davey` | Triển khai DAVE / end-to-end encryption cho voice | Discord yêu cầu E2EE cho voice; đây là dependency bắt buộc để voice hoạt động đúng với stack hiện tại |
| `@noble/ciphers` | Cung cấp `xchacha20poly1305` dùng bởi `@discordjs/voice` để mã hóa voice packet | Không import trực tiếp trong source; cần có trong dependency để runtime voice mã hóa gói tin đúng |
| `opusscript` | Opus encoder fallback (pure JS) | Hỗ trợ phát Opus silence frame; không cần native build riêng trong nhiều môi trường |
| `pino` | Structured JSON logging | Log là bề mặt quan sát chính |
| `yaml` | Parse YAML config | Dùng trong `src/config.ts` |
| `dotenv` | Load `.env` vào `process.env` | Được gọi sớm trong `src/index.ts` và `src/cli.ts`; không override env đã có |

Dev dependencies: `typescript`, `tsx`, `vitest`, `@types/node`.

## Quyết định thiết kế / trade-off

- **Single process, nhiều bot:** đơn giản để deploy và quan sát; trade-off là process-level crash ảnh hưởng toàn bộ (được giảm thiểu bằng xử lý lỗi và restart bằng supervisor).
- **Mỗi bot một client:** cô lập token/session/voice state rõ ràng; tốn tài nguyên hơn so với các mô hình phức tạp hơn nhưng dễ debug.
- **Config YAML + restart để áp dụng:** hành vi minh bạch, ít trạng thái runtime ẩn; trade-off là không có hot-reload/runtime control.
- **Không có HTTP endpoint:** giảm bề mặt tấn công và độ phức tạp; trade-off là operator phải dựa vào log/process manager.
- **Keep-alive silence:** gửi Opus silence frame 20ms để giữ session audio “active”; trade-off là có traffic nhỏ liên tục nhưng tăng độ ổn định thực tế.
- **Backoff + jitter + watchdog:** tránh reconnect storm và tự phát hiện lệch trạng thái (bot bị kéo khỏi channel nhưng connection object còn sống).
- **Validation nghiêm ngặt (strict unknown key, snowflake string):** bắt lỗi cấu hình sớm; trade-off là config phải cẩn thận hơn (đặc biệt ID phải quoted).

## Ranh giới có chủ ý (không có trong code)

- Không có slash command / message command / permission management bot.
- Không có web dashboard, metrics endpoint, hay HTTP health endpoint.
- Không tự tạo guild/channel; không tự thay đổi quyền Discord.
- Không hỗ trợ Stage channel (`ChannelType.GuildVoice` only).
- Không đảm bảo chống mọi hình thức disconnect phía Discord; mục tiêu là tự phục hồi nhanh và đáng tin cậy.