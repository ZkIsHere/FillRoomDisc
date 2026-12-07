# Cấu hình

FillRoomDisc dùng file YAML để cấu hình. File mẫu là `config/config.example.yaml`; file chạy thật thường là `config/config.yaml` (đã được `.gitignore`).

## Tổng quan

- Loader: `src/config.ts` (`loadConfig()`).
- Định dạng: YAML object.
- Schema: **snake_case**.
- Strict: key không nằm trong schema sẽ bị báo lỗi.
- String values hỗ trợ `${ENV_VAR}` expansion.
- `.env` được tự load khi chạy CLI/runtime (`dotenv.config({ quiet: true })`), nhưng biến môi trường đã có sẵn trong shell/system **được ưu tiên** hơn `.env`.
- Validation là **aggregated**: cố gắng báo nhiều lỗi cùng lúc.

## Đường dẫn và cách load

- Mặc định CLI/runtime dùng `--config config/config.yaml`.
- `npm run check` dùng: `tsx src/cli.ts --check-config --config config/config.yaml`.
- Nên chạy lệnh từ **thư mục gốc dự án** vì `.env` và đường dẫn config mặc định là đường dẫn tương đối.

## Precedence (thứ tự merge)

Giá trị cuối cùng được resolve theo thứ tự:

1. **Built-in defaults** (trong code)
2. **`global`**
3. **`bots[i]` (per-bot override)**

```mermaid
flowchart LR
    A["Built-in defaults\n(code)"] --> D["Resolved bot config"]
    B["global"] --> D
    C["bots[i] override"] --> D
```

Sau merge, mỗi bot phải có đủ: `token`, `guild_id`, `voice_channel`.

## Schema

### Top-level keys

| Key | Kiểu | Bắt buộc | Mặc định | Mô tả |
|---|---|---:|---|---|
| `global` | object | Không | `{}` | Giá trị mặc định cho mọi bot. |
| `bots` | array (non-empty) | Có | — | Danh sách bot. Mỗi phần tử là object bot. |

Key lạ ở top-level sẽ bị reject.

### `global` / per-bot common fields

Các field này có thể đặt ở `global` và/hoặc override trong từng bot (trừ `token` và `name` chỉ có ý nghĩa per-bot).

| Field | Kiểu | Bắt buộc sau merge | Default | Override theo bot? | Ràng buộc / Ghi chú |
|---|---|---:|---|---:|---|
| `name` | string | Không (bot) | `bot-<index>` (1-based) | Có (chỉ bot) | Nếu có thì không được rỗng. Tên bot phải **unique**. |
| `token` | string | Có (bot) | — | Có (chỉ bot) | Bắt buộc cho từng bot. Không rỗng, không placeholder. Không được trùng token giữa các bot. |
| `is_muted` | boolean | Không | `false` | Có | Self-mute khi join/rejoin. |
| `is_deaf` | boolean | Không | `false` | Có | Self-deafen khi join/rejoin. |
| `guild_id` | string snowflake | Có | — | Có | Phải là chuỗi số 17-20 chữ số, ví dụ `"123456789012345678"`. |
| `voice_channel` | string snowflake | Có | — | Có | Phải là chuỗi snowflake, channel type phải là Guild Voice thường. Field đúng là `voice_channel` (không phải `void_channel`). |
| `reconnect` | object | Không | xem bên dưới | Có (merge lồng) | Cấu hình retry/backoff. |
| `keep_alive` | object | Không | xem bên dưới | Có (merge lồng) | Cấu hình keep-alive audio. |
| `watchdog_interval_ms` | integer | Không | `15000` | Có | Phải `> 0`. Đơn vị ms. |
| `log_level` | enum string | Không | `info` | Có | Một trong: `trace`, `debug`, `info`, `warn`, `error`, `fatal`. |

### `reconnect` object

| Field | Kiểu | Bắt buộc | Default | Override theo bot? | Ràng buộc |
|---|---|---:|---:|---:|---|
| `base_delay_ms` | integer | Không | `1000` | Có | `> 0` |
| `max_delay_ms` | integer | Không | `60000` | Có | `> 0` và phải `>= base_delay_ms` (kể cả sau merge) |
| `max_attempts` | integer | Không | `0` | Có | `>= 0`; `0` = **không giới hạn** retry |
| `stable_reset_ms` | integer | Không | `60000` | Có | `> 0`; sau khi connection ổn định đủ lâu thì reset backoff |

### `keep_alive` object

| Field | Kiểu | Bắt buộc | Default | Override theo bot? | Ràng buộc |
|---|---|---:|---:|---:|---|
| `enabled` | boolean | Không | `true` | Có | Bật/tắt silence keep-alive audio |

## Ý nghĩa `is_muted` / `is_deaf`

| `is_muted` | `is_deaf` | Kết quả |
|---:|---:|---|
| `false` | `false` | Bot vào voice bình thường (không self-mute/deafen) |
| `true` | `false` | Bot tự mute |
| `false` | `true` | Bot tự deafen (thực tế Discord client thường vẫn nghe/hiển thị theo trạng thái phù hợp; hành vi server-side phụ thuộc Discord) |
| `true` | `true` | Bot tự mute + self-deafen (phổ biến cho bot "giữ chỗ") |

Lưu ý: bot áp dụng các flag này khi join/rejoin. Bot **không** chủ động “đấu” lại nếu moderator thực hiện server mute/deafen trong lúc bot đang ở trong kênh.

## Biến môi trường và `.env`

### Quy tắc

- Mọi string trong YAML đều được expand `${ENV_VAR}` trước khi validate.
- Ví dụ: `token: "${DISCORD_BOT_1_TOKEN}"`.
- Nếu biến thiếu: loader ghi issue kiểu `Missing environment variable "..." referenced as ${...}`.
- `dotenv` được load tự động ở `src/index.ts` và `src/cli.ts`.
- Env thật trong shell/system có ưu tiên hơn giá trị trong `.env`.

### File mẫu `.env`

```dotenv
DISCORD_BOT_1_TOKEN=your-discord-bot-token-1
DISCORD_BOT_2_TOKEN=your-discord-bot-token-2
LOG_LEVEL=info
```

`LOG_LEVEL` trong `.env` chỉ là biến môi trường gợi ý; level thực tế của runtime được chọn theo: `--log-level` CLI > `LOG_LEVEL` env > `info` (và config `log_level` vẫn là field config cho bot/global theo schema). Hãy dùng `global.log_level` / per-bot `log_level` trong YAML để điều khiển level có cấu trúc rõ ràng.

## Ví dụ cấu hình

### 1) Tối thiểu (1 bot, dùng `global`)

```yaml
global:
  guild_id: "123456789012345678"
  voice_channel: "234567890123456789"

bots:
  - name: "main-bot"
    token: "${DISCORD_BOT_1_TOKEN}"
```

### 2) Multi-bot / multi-guild với override

```yaml
global:
  is_muted: false
  is_deaf: false
  guild_id: "123456789012345678"
  voice_channel: "234567890123456789"
  reconnect:
    base_delay_ms: 1000
    max_delay_ms: 60000
    max_attempts: 0
    stable_reset_ms: 60000
  keep_alive:
    enabled: true
  watchdog_interval_ms: 15000
  log_level: info

bots:
  - name: "lobby-bot"
    token: "${DISCORD_BOT_1_TOKEN}"

  - name: "afk-bot"
    token: "${DISCORD_BOT_2_TOKEN}"
    guild_id: "999999999999999999"
    voice_channel: "888888888888888888"
    is_muted: true
    is_deaf: true
    log_level: debug
```

### 3) Nâng cao (reconnect/keep_alive/watchdog/log_level override)

```yaml
global:
  guild_id: "123456789012345678"
  voice_channel: "234567890123456789"
  log_level: info
  watchdog_interval_ms: 15000
  reconnect:
    base_delay_ms: 1000
    max_delay_ms: 60000
    max_attempts: 0
    stable_reset_ms: 60000
  keep_alive:
    enabled: true

bots:
  - name: "stable-bot"
    token: "${DISCORD_BOT_1_TOKEN}"
    watchdog_interval_ms: 10000
    reconnect:
      base_delay_ms: 2000
      max_delay_ms: 120000
      max_attempts: 20
      stable_reset_ms: 30000
    keep_alive:
      enabled: true
    log_level: warn
```

## Quy tắc validation quan trọng

- **YAML phải đúng cú pháp**: lỗi sẽ có `line`/`column` và path `config`.
- **Top-level phải là object**.
- **`bots` bắt buộc** và phải là array **không rỗng**.
- Mỗi bot phải là object.
- Key lạ bị reject (strict). Ví dụ: `global.void_channel` là lỗi; field đúng là `voice_channel`.
- `guild_id` / `voice_channel`:
  - phải là string
  - phải match regex `^\d{17,20}$`
  - nếu viết số không có ngoặc (YAML number), validator sẽ báo lỗi và gợi ý bọc dấu ngoặc để tránh mất độ chính xác
- `token`:
  - bắt buộc cho từng bot
  - không rỗng
  - không phải placeholder phổ biến (`your_token_here`, `changeme`, `<token>`, ...)
  - không trùng giữa các bot
- `name`: nếu có thì không rỗng; tên (kể cả default `bot-<index>`) phải unique.
- `watchdog_interval_ms`, reconnect delays/stable reset phải là integer `> 0`.
- `reconnect.max_attempts` phải là integer `>= 0`.
- `reconnect.max_delay_ms >= reconnect.base_delay_ms` (được kiểm tra khi đọc và sau merge).
- `log_level` chỉ nhận `trace|debug|info|warn|error|fatal`.
- Numeric fields phải là integer (không chấp nhận float/NaN/Infinity).

## Ví dụ lỗi validation

Khi config sai, CLI/runtime in lỗi dạng:

```text
Configuration validation failed with 2 issue(s):
1. bots[0].guild_id: Missing required "guild_id" after merging global and bot config (quoted snowflake string).
2. bots[0].voice_channel: Missing required "voice_channel" after merging global and bot config (quoted snowflake string).
```

Các pattern lỗi thường thấy:

- Thiếu env var:
  - `bots[0].token: Missing environment variable "DISCORD_BOT_1_TOKEN" referenced as ${DISCORD_BOT_1_TOKEN}. Define it in the environment or .env before loading this config.`
- YAML sai cú pháp:
  - `config: Invalid YAML in ".../config.yaml" (line X, column Y): ...`
- ID không được quote:
  - `global.guild_id: Discord IDs must be quoted strings to avoid precision loss. Got numeric value ...; change it to "..." (quoted) in YAML.`
- Key gõ sai:
  - `global.void_channel: Unknown key "void_channel". Allowed keys: ...`

## CLI validation / dry-run

### `--check-config`

Kiểm tra config và in tóm tắt đã mask token.

```powershell
$env:DISCORD_BOT_1_TOKEN='dummy-token-1'
$env:DISCORD_BOT_2_TOKEN='dummy-token-2'
npx tsx src/cli.ts --check-config --config config/config.example.yaml
```

Output mẫu:

```text
Config OK: 2 bot(s)

Bots: 2
Name       Guild ID            Voice Channel       Mute   Deaf   Log Level  Token            
---------  ------------------  ------------------  -----  -----  ---------  -----------------
lobby-bot  123456789012345678  234567890123456789  false  false  info       dumm...<redacted>
afk-bot    123456789012345678  345678901234567890  true   true   info       dumm...<redacted>
```

### `--dry-run`

In config đã resolve đầy đủ dưới dạng JSON, nhưng token đã bị mask (`maskToken()` -> `prefix...<redacted>`).

```powershell
$env:DISCORD_BOT_1_TOKEN='dummy-token-1'
$env:DISCORD_BOT_2_TOKEN='dummy-token-2'
npx tsx src/cli.ts --dry-run --config config/config.example.yaml
```

Ý nghĩa output:
- Đây là **config đã merge** (defaults + global + bot), nên bạn thấy đầy đủ field kể cả field không khai báo trong YAML.
- `token` chỉ hiển thị vài ký tự đầu + `...<redacted>`.
- Không có kết nối Discord nào được thực hiện.

## Khuyến nghị cấu hình production

- Dùng `${ENV_VAR}` cho token; không hardcode token trong YAML.
- Đặt `config/config.yaml` và `.env` ngoài VCS (đã gitignore).
- Giữ `max_attempts: 0` (unlimited) cho bot cần chạy 24/7, trừ khi bạn có chiến lược alert/restart riêng.
- Giữ `keep_alive.enabled: true` trừ khi bạn có lý do rõ ràng để tắt.
- Dùng `watchdog_interval_ms` khoảng 10000–30000ms (mặc định 15000ms là hợp lý).
- Đặt `log_level: info` mặc định; bật `debug` khi điều tra reconnect/permission.
- Đảm bảo bot có quyền `ViewChannel` + `Connect` và channel là voice thường.

## Lỗi thường gặp

| Lỗi | Nguyên nhân | Cách sửa |
|---|---|---|
| `Unknown key "void_channel"` | Gõ sai tên field | Đổi thành `voice_channel` |
| ID bị báo “quoted strings...” | Viết ID dạng số trong YAML | Bọc ID trong dấu ngoặc kép: `"123..."` |
| `Duplicate token detected` | Hai bot dùng chung token | Mỗi bot cần token riêng |
| `Missing required "guild_id"/"voice_channel" after merging...` | Chưa đặt ở global và bot cũng không override | Thêm field vào global hoặc bot tương ứng |
| `Missing environment variable ...` | Chưa set env / `.env` thiếu key | Set env hoặc thêm vào `.env` |
| Bot connect nhưng không vào được voice | Channel không phải Guild Voice, bot thiếu quyền, bot chưa ở guild | Kiểm tra loại channel và quyền bot |
| Sửa config nhưng không thấy đổi | Runtime chỉ đọc config lúc startup | Restart process |