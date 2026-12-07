# FillRoomDisc

FillRoomDisc là một tiến trình Node.js chạy dài hạn (long-running) dùng để giữ **một hoặc nhiều bot Discord** ở trong các **voice channel** được cấu hình, mục tiêu hoạt động 24/7. Mỗi bot dùng một Discord client riêng, tự join voice, tự xử lý reconnect khi rớt kết nối, và có watchdog kiểm tra định kỳ để đảm bảo bot vẫn ở đúng kênh.

> **Quan trọng:** Đây là bot Discord dạng **Bot Token** (Discord Bot application). Không dùng self-bot/user token — hành vi đó vi phạm Discord ToS và có thể khiến tài khoản bị khóa.

## Mục lục

- [Tính năng](#tính-năng)
- [Yêu cầu](#yêu-cầu)
- [Bắt đầu nhanh](#bắt-đầu-nhanh)
- [Cách chạy](#cách-chạy)
- [Cấu hình (tóm tắt)](#cấu-hình-tóm-tắt)
- [Cấu trúc dự án](#cấu-trúc-dự-án)
- [Các thành phần](#các-thành-phần)
- [Hành vi runtime](#hành-vi-runtime)
- [Bảo mật](#bảo-mật)
- [Troubleshooting nhanh](#troubleshooting-nhanh)
- [Deployment nhanh](#deployment-nhanh)
- [Tài liệu](#tài-liệu)
- [Lệnh phát triển](#lệnh-phát-triển)
- [Giới hạn hiện tại](#giới-hạn-hiện-tại)
- [License](#license)

## Tính năng

- Chạy **nhiều bot trong một process** (một Discord client cho mỗi bot).
- Mỗi bot join một voice channel đích theo `guild_id` + `voice_channel`.
- Tự áp dụng `selfMute` / `selfDeaf` khi join và khi rejoin.
- Tự reconnect với **exponential backoff + jitter** khi login/voice gặp lỗi tạm thời.
- **Watchdog** định kỳ kiểm tra trạng thái kết nối và trạng thái voice của chính bot (dựa trên cache, không gọi REST polling thêm).
- **Keep-alive silence** (Opus silence frame) để giữ kết nối voice ổn định hơn; có thể tắt bằng config.
- **Config YAML** với `global` + `bots[]`, hỗ trợ override theo bot, hỗ trợ `${ENV_VAR}` expansion.
- Validation config tổng hợp (báo nhiều lỗi cùng lúc), mask token trong output/log.
- CLI có `--check-config`, `--dry-run`, `--config`, `--log-level`.
- Logging có cấu trúc bằng **pino**; token được redact.
- Quan sát trạng thái qua log (không có HTTP control plane).

## Yêu cầu

- **Node.js >= 20** (xem `package.json` → `engines`).
- Một Discord application/bot token hợp lệ cho từng bot.
- Bot phải đã ở trong guild đích, có quyền **View Channel** và **Connect** ở voice channel đích.
- Channel đích phải là **Guild Voice Channel** thường (không hỗ trợ Stage channel).
- Chạy lệnh từ **thư mục gốc dự án** để đường dẫn tương đối như `.env` và `config/config.yaml` được resolve đúng.

## Bắt đầu nhanh

### 1) Tạo Discord Bot và mời vào server

1. Vào [Discord Developer Portal](https://discord.com/developers/applications) → tạo Application → tab **Bot** → tạo bot và copy **Bot Token**.
2. Mời bot vào server với scope `bot` và quyền tối thiểu `ViewChannel` + `Connect`.
   - Permission integer: `1049600` (`View Channel` + `Connect`).
   - URL mẫu (thay `YOUR_CLIENT_ID`):

```text
https://discord.com/oauth2/authorize?client_id=YOUR_CLIENT_ID&scope=bot&permissions=1049600
```

3. Không cần bật privileged intents (code chỉ dùng `Guilds` và `GuildVoiceStates`).
4. Bật **Developer Mode** trong Discord (User Settings → Advanced → Developer Mode), sau đó copy ID:
   - Right-click server → **Copy Server ID** (guild_id)
   - Right-click voice channel → **Copy Channel ID** (voice_channel)

### 2) Tạo file cấu hình và `.env`

```powershell
Copy-Item config\config.example.yaml config\config.yaml
Copy-Item .env.example .env
```

Điền token thật vào `.env`:

```dotenv
DISCORD_BOT_1_TOKEN=your-real-bot-token-1
DISCORD_BOT_2_TOKEN=your-real-bot-token-2
```

Sửa `config/config.yaml` với `guild_id` / `voice_channel` thật (ID phải là **chuỗi có dấu ngoặc**, ví dụ `"123456789012345678"`).

### 3) Cài dependency và kiểm tra config

```powershell
npm install
npm run check
```

`npm run check` chạy `tsx src/cli.ts --check-config --config config/config.yaml` và sẽ in `Config OK: ...` nếu config hợp lệ.

### 4) Chạy

```powershell
npm run dev
```

Hoặc build + chạy production:

```powershell
npm run build
npm start
```

## Cách chạy

| Lệnh | Mục đích | Ghi chú |
|---|---|---|
| `npm run dev` | Chạy runtime bằng `tsx src/index.ts` | Dùng cho local/dev |
| `npm run build` | Biên dịch TypeScript (`tsc -p tsconfig.build.json`) ra `dist/` | Cần trước khi `npm start` |
| `npm start` | Chạy `node dist/index.js` | Production/local sau build |
| `npm run check` | Validate `config/config.yaml` | Chạy CLI `--check-config` |
| `npm test` | Chạy test bằng Vitest | `vitest run` |
| `npm run typecheck` | Type-check toàn bộ (`tsc -p tsconfig.json --noEmit`) | Bao gồm cả tests |

### Chạy CLI trực tiếp

```powershell
# Xem trợ giúp
npx tsx src/cli.ts --help

# Validate config (exit 0 nếu OK, exit 1 nếu lỗi config)
npx tsx src/cli.ts --check-config --config config/config.yaml

# In config đã resolve + redacted JSON
npx tsx src/cli.ts --dry-run --config config/config.yaml

# Override log level lúc chạy runtime
npx tsx src/index.ts --config config/config.yaml --log-level debug
```

### Output thực tế (ví dụ với `config/config.example.yaml` + env dummy)

`--help`:

```text
FillRoomDisc - keep Discord bots in voice channels 24/7

Usage:
  tsx src/cli.ts [options]
  node dist/index.js [options]

Options:
  --config <path>        Path to YAML config (default: config/config.yaml)
  --check-config         Validate config and print a redacted summary
  --dry-run              Load config and print fully resolved redacted config
  --log-level <level>    Override log level (trace|debug|info|warn|error|fatal)
  --help                 Show this help message
```

`--check-config --config config/config.example.yaml` (khi đã set env token):

```text
Config OK: 2 bot(s)

Bots: 2
Name       Guild ID            Voice Channel       Mute   Deaf   Log Level  Token            
---------  ------------------  ------------------  -----  -----  ---------  -----------------
lobby-bot  123456789012345678  234567890123456789  false  false  info       dumm...<redacted>
afk-bot    123456789012345678  345678901234567890  true   true   info       dumm...<redacted>
```

`--dry-run` in JSON đã resolve đầy đủ và token bị mask (`dumm...<redacted>` trong ví dụ). Token **không bao giờ** được in raw.

`--dry-run --config config/config.example.yaml` (rút gọn cấu trúc, 2 bot):

```json
{
  "bots": [
    {
      "name": "lobby-bot",
      "token": "dumm...<redacted>",
      "isMuted": false,
      "isDeaf": false,
      "guildId": "123456789012345678",
      "voiceChannelId": "234567890123456789",
      "reconnect": { "baseDelayMs": 1000, "maxDelayMs": 60000, "maxAttempts": 0, "stableResetMs": 60000 },
      "keepAlive": { "enabled": true },
      "watchdogIntervalMs": 15000,
      "logLevel": "info"
    }
  ]
}
```

### Exit code (CLI/runtime)

- `0`: thành công (`--help`, `--check-config`, `--dry-run` hợp lệ; runtime shutdown bình thường theo signal).
- `1`: lỗi config/validation, hoặc lỗi runtime fatal (ví dụ tất cả bot fatal, unhandled exception/rejection).
- `2`: lỗi tham số CLI / không có command mode hợp lệ.

## Cấu hình (tóm tắt)

- File mặc định: `config/config.yaml` (copy từ `config/config.example.yaml`).
- `.env` được tự load bởi `src/index.ts` và `src/cli.ts` (dotenv, `quiet: true`). Biến môi trường **đã có sẵn** trong shell sẽ thắng giá trị trong `.env`.
- Mọi string trong config đều hỗ trợ `${ENV_VAR}`.
- Schema dùng **snake_case** và **strict**: key lạ (ví dụ `void_channel`) sẽ bị reject.
- Thứ tự precedence: **defaults trong code → `global` → bot override**.
- Sau khi merge, mỗi bot bắt buộc có `token`, `guild_id`, `voice_channel`.

Ví dụ precedence ngắn:

```yaml
global:
  guild_id: "123456789012345678"
  voice_channel: "234567890123456789"
  is_muted: false
bots:
  - name: "lobby-bot"
    token: "${DISCORD_BOT_1_TOKEN}"      # kế thừa guild/channel/mute từ global
  - name: "afk-bot"
    token: "${DISCORD_BOT_2_TOKEN}"
    is_muted: true                         # override chỉ bot này
```

Chi tiết đầy đủ: [`docs/configuration.md`](docs/configuration.md).

## Cấu trúc dự án

```text
FillRoomDisc/
├─ config/
│  ├─ config.example.yaml      # Mẫu config (copy thành config.yaml)
│  └─ config.yaml              # Config thật (gitignored)
├─ docs/                       # Tài liệu dự án
├─ src/
│  ├─ index.ts                 # Runtime entrypoint (startup/shutdown/supervision)
│  ├─ cli.ts                   # Parse CLI args + check/dry-run output
│  ├─ config.ts                # Load YAML, env expansion, validate, resolve
│  ├─ logger.ts                # Tạo pino logger + redact token
│  ├─ backoff.ts               # Exponential backoff + jitter
│  └─ bot/
│     ├─ BotInstance.ts        # Vòng đời 1 bot (gateway login/reconnect/session)
│     ├─ VoiceKeeper.ts        # Join voice, watchdog, reconnect, keep-alive
│     ├─ silence.ts            # SilenceStream Opus frame liên tục
│     └─ errors.ts             # Phân loại lỗi fatal/transient + redact
├─ tests/                      # Vitest tests (config/backoff/errors/silence)
├─ .env.example                # Mẫu biến môi trường
├─ package.json
├─ tsconfig.json
└─ tsconfig.build.json
```

## Các thành phần

Mỗi thành phần dưới đây có tài liệu chi tiết ở `docs/components/`. Phần này chỉ tóm tắt trách nhiệm và ranh giới.

### Config (`src/config.ts`) — [`docs/components/config.md`](docs/components/config.md)

- **Trách nhiệm:** Đọc YAML, expand `${ENV_VAR}`, validate schema/rule, merge defaults+global+bot thành `ResolvedConfig`.
- **Đầu vào:** đường dẫn file config + env (`process.env` hoặc object env được truyền vào).
- **Đầu ra:** `ResolvedConfig` an toàn để runtime dùng; hoặc ném `ConfigError` chứa danh sách issue.
- **Lỗi đáng chú ý:** YAML sai cú pháp (có line/column), thiếu field bắt buộc, ID không phải snowflake string, token trùng/placeholder, unknown key, env var thiếu.

### CLI (`src/cli.ts`) — [`docs/components/cli.md`](docs/components/cli.md)

- **Trách nhiệm:** Parse argument, in usage, chạy `--check-config`/`--dry-run` với output đã mask token.
- **Đầu vào:** `argv`, `env`.
- **Đầu ra:** exit code (`0/1/2`) và text/JSON ra stdout/stderr.
- **Lỗi đáng chú ý:** arg không hợp lệ → exit 2; config invalid → in `ConfigError.format()` và exit 1.

### Runtime / Entrypoint (`src/index.ts`) — [`docs/components/runtime.md`](docs/components/runtime.md)

- **Trách nhiệm:** Load `.env`, parse CLI/runtime args, load config, tạo logger gốc/per-bot, start tất cả bot, xử lý signal và crash process-level.
- **Đầu vào:** argv/env/config đã resolve.
- **Đầu ra:** process chạy nền giữ bot online; exit code theo tình huống.
- **Lỗi đáng chú ý:** mọi bot fatal sau startup → log rồi shutdown với exit 1; `unhandledRejection`/`uncaughtException` → log fatal và shutdown exit 1.

### Logger (`src/logger.ts`) — [`docs/components/logger.md`](docs/components/logger.md)

- **Trách nhiệm:** Tạo pino logger có timestamp ISO và redact các field token.
- **Đầu vào:** level + base fields.
- **Đầu ra:** `pino.Logger` dùng chung; runtime tạo child logger theo bot.
- **Lỗi đáng chú ý:** logger không che được token nếu bạn tự log raw token ra ngoài pino; code hiện tại dùng `describeError()`/redact để giảm rủi ro.

### Backoff (`src/backoff.ts`) — [`docs/components/backoff.md`](docs/components/backoff.md)

- **Trách nhiệm:** Tính delay reconnect/login theo exponential backoff có jitter và giới hạn attempts.
- **Đầu vào:** `baseDelayMs`, `maxDelayMs`, `maxAttempts`, `jitterRatio`, `random` (injectable cho test).
- **Đầu ra:** `{ delayMs, attempt }` hoặc `null` khi hết attempts.
- **Lỗi đáng chú ý:** option không hợp lệ sẽ throw `Error` ngay khi khởi tạo.

### Error helpers (`src/bot/errors.ts`) — [`docs/components/errors.md`](docs/components/errors.md)

- **Trách nhiệm:** Phân loại lỗi login/gateway fatal-vs-transient, nhận diện close code fatal, và format lỗi an toàn (redact secret).
- **Đầu vào:** giá trị `unknown` (error/close event/object/string).
- **Đầu ra:** boolean phân loại + chuỗi mô tả đã redact.
- **Lỗi đáng chú ý:** nếu Discord trả shape lỗi mới lạ, classifier có thể không nhận ra là fatal; hệ thống sẽ thiên về retry (an toàn hơn cho transient) nhưng cần xem log.

### Silence keep-alive (`src/bot/silence.ts`) — [`docs/components/silence.md`](docs/components/silence.md)

- **Trách nhiệm:** Cung cấp `SilenceStream` (Readable) phát frame Opus silence liên tục, có backpressure.
- **Đầu vào:** tùy chọn `intervalMs`, `frame`.
- **Đầu ra:** stream Opus packets (`0xF8 0xFF 0xFE`, mặc định mỗi 20ms).
- **Lỗi đáng chú ý:** stream bị destroy sẽ dừng timer; player/connection lỗi sẽ được `VoiceKeeper` xử lý để restart.

### VoiceKeeper (`src/bot/VoiceKeeper.ts`) — [`docs/components/voice-keeper.md`](docs/components/voice-keeper.md)

- **Trách nhiệm:** Join/rejoin đúng voice channel, kiểm tra quyền, theo dõi watchdog, chạy keep-alive audio, quản lý backoff reconnect voice.
- **Đầu vào:** `discord.js Client` đã login + `ResolvedBotConfig` + logger.
- **Đầu ra:** trạng thái voice (`idle/connecting/connected/reconnecting/fatal`) và side effects join/rejoin audio.
- **Lỗi đáng chú ý:** channel thiếu/sai loại/bị xóa hoặc close code fatal → fatal; lỗi tạm thời (fetch/join/timeout/disconnect) → retry.

### BotInstance (`src/bot/BotInstance.ts`) — [`docs/components/bot-instance.md`](docs/components/bot-instance.md)

- **Trách nhiệm:** Quản lý vòng đời một bot: tạo client, login với retry/backoff, gắn event gateway, khởi động VoiceKeeper, recreate client khi session invalidated.
- **Đầu vào:** `ResolvedBotConfig` + logger.
- **Đầu ra:** trạng thái bot (`idle/connecting/connected/reconnecting/fatal/stopped`).
- **Lỗi đáng chú ý:** login fatal (token sai/thiếu quyền intents/401/403/close code fatal) → bot đó fatal; lỗi transient → retry. `start()` không reject và có timeout settle 30s.

## Hành vi runtime

- Khi khởi động, runtime load config, tạo root logger (level từ `--log-level` → `LOG_LEVEL` env → `info`), sau đó tạo child logger cho từng bot với `bot/guildId/voiceChannelId` và level riêng của bot.
- Tất cả bot được start song song (`Promise.allSettled`). Một bot lỗi khởi động không chặn bot khác.
- `BotInstance.start()` resolve khi bot đạt trạng thái ready/fatal đầu tiên hoặc sau ~30 giây; các retry tạm thời vẫn tiếp tục nền.
- Nếu **tất cả** bot đều fatal sau startup, process log lỗi và exit 1 (để supervisor bên ngoài restart/alert).
- `SIGINT`/`SIGTERM` → graceful shutdown (stop tất cả bot), timeout cứng 10 giây rồi exit 0.
- `unhandledRejection` / `uncaughtException` → log fatal rồi shutdown exit 1.
- Dùng log để theo dõi trạng thái runtime.

Chi tiết state machine, backoff, watchdog, keep-alive: [`docs/lifecycle.md`](docs/lifecycle.md).

## Bảo mật

- Chỉ dùng **Discord Bot Token** thật từ Developer Portal. Không dùng user token/self-bot.
- Không commit `config/config.yaml` và `.env` (đã được gitignore).
- Token được mask trong CLI (`maskToken`) và redact trong pino logger / error formatter.
- Ưu tiên truyền token qua biến môi trường (`${ENV_VAR}`) thay vì hardcode trong YAML.
- Khi nghi ngờ lộ token: rotate token ngay trong Discord Developer Portal.

## Troubleshooting nhanh

| Triệu chứng | Kiểm tra nhanh | Xem thêm |
|---|---|---|
| `Config OK` không đạt / báo nhiều lỗi | Chạy `npm run check` hoặc `--check-config --config ...` để xem `path: message` | [`docs/troubleshooting.md`](docs/troubleshooting.md) |
| Bot không join được voice | Kiểm tra `guild_id`/`voice_channel` (phải là string số có ngoặc), bot đã ở guild, quyền View/Connect | [`docs/troubleshooting.md`](docs/troubleshooting.md) |
| Token invalid / login fatal | Kiểm tra token trong `.env`, regenerate token trong Developer Portal | [`docs/troubleshooting.md`](docs/troubleshooting.md) |
| Bot bị rớt voice thỉnh thoảng | Xem log reconnect/watchdog; đây là hành vi được thiết kế để tự phục hồi | [`docs/lifecycle.md`](docs/lifecycle.md) |
| Config sửa nhưng bot không đổi hành vi | Cần restart process (không có runtime control API) | [`docs/configuration.md`](docs/configuration.md) |

## Deployment nhanh

- Chạy như một tiến trình Node.js dài hạn dưới process manager (ví dụ `systemd`, PM2, NSSM, Docker + restart policy).
- Đảm bảo `config/config.yaml` và biến môi trường/token được mount/cung cấp an toàn.
- Theo dõi log stdout/stderr (pino JSON).

Xem hướng dẫn chi tiết: [`docs/deployment.md`](docs/deployment.md).

## Tài liệu

- [docs/README.md](docs/README.md) — Index tài liệu
- [docs/architecture.md](docs/architecture.md) — Kiến trúc và design
- [docs/configuration.md](docs/configuration.md) — Tham chiếu config đầy đủ
- [docs/lifecycle.md](docs/lifecycle.md) — Vòng đời runtime/reconnect/watchdog
- [docs/troubleshooting.md](docs/troubleshooting.md) — Sự cố thường gặp
- [docs/deployment.md](docs/deployment.md) — Chạy production / process manager
- [docs/development.md](docs/development.md) — Ghi chú phát triển
- [docs/components/](docs/components/) — Tài liệu từng module

## Lệnh phát triển

```powershell
npm install
npm run typecheck
npm test
npm run build
npm run check
```

Xem thêm: [`docs/development.md`](docs/development.md).

## Giới hạn hiện tại

- Thay đổi config (mute/deaf/guild/channel/reconnect/...) **chỉ có hiệu lực sau khi restart**. Không có runtime control API hay slash command.
- `selfMute`/`selfDeaf` được áp dụng khi join/rejoin; bot **không chủ động “đấu”** với hành động server mute/deafen của moderator trong lúc đang kết nối.
- Keep-alive là silence traffic giúp kết nối ổn định hơn, nhưng **không đảm bảo** loại bỏ mọi disconnect từ phía Discord; watchdog + reconnect sẽ tự phục hồi.
- `reconnect.max_attempts` áp dụng cho cả login retry và voice reconnect của bot đó.
- Log là nguồn quan sát duy nhất (không có metrics/health endpoint).
- Chỉ hỗ trợ channel type `GuildVoice` thường (không hỗ trợ Stage channel).
- Validation config được viết tay trong `src/config.ts` (không dùng thư viện schema/validation bên ngoài).

## License

MIT © 2026 [ZkIsHere](https://github.com/ZkIsHere). Xem [`LICENSE`](LICENSE).

