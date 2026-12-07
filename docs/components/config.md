# Cấu hình (`src/config.ts`)

## 1. Mục đích

`src/config.ts` là module chịu trách nhiệm **đọc, mở rộng biến môi trường, kiểm tra hợp lệ, merge mặc định, và chuẩn hoá** cấu hình YAML cho toàn bộ tiến trình FillRoomDisc. Nó biến một file YAML (có thể chứa `${ENV_VAR}`) thành một `ResolvedConfig` sẵn sàng cho runtime: mọi bot đều có đủ `token`, `guildId`, `voiceChannelId`, reconnect/keep-alive/watchdog/log level đã được resolve.

Module này nằm ở ranh giới đầu vào: `src/cli.ts` và `src/index.ts` đều gọi `loadConfig()` trước khi làm bất kỳ thao tác nào khác với config.

## 2. Vị trí & phụ thuộc

- **Đường dẫn:** `src/config.ts`
- **Import nội bộ:** không (module lá).
- **Phụ thuộc ngoài (Node / npm):**
  - `node:fs` — đọc file (`readFileSync`).
  - `node:path` — resolve đường dẫn config (`path.resolve`).
  - `yaml` (`parse`, `YAMLParseError`) — parse YAML.
- **Được dùng bởi:**
  - `src/cli.ts` — `loadConfig`, `maskToken`, `toSafeConfig`, `ConfigError`, các type.
  - `src/index.ts` — `loadConfig`, `ConfigError`, `LogLevel`.
  - `src/logger.ts` — type `LogLevel`.
  - `src/bot/VoiceKeeper.ts`, `src/bot/BotInstance.ts` — type `ResolvedBotConfig`.
  - `src/backoff.ts` không phụ thuộc config (nhưng các giá trị reconnect được lấy từ config).
- **Tài liệu liên quan:** [`../configuration.md`](../configuration.md), [`./cli.md`](./cli.md), [`./runtime.md`](./runtime.md), [`./logger.md`](./logger.md).

## 3. API công khai

```ts
export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface ReconnectConfig {
  baseDelayMs: number;
  maxDelayMs: number;
  maxAttempts: number;
  stableResetMs: number;
}

export interface KeepAliveConfig {
  enabled: boolean;
}

export interface ResolvedBotConfig {
  name: string;
  token: string;
  isMuted: boolean;
  isDeaf: boolean;
  guildId: string;
  voiceChannelId: string;
  reconnect: ReconnectConfig;
  keepAlive: KeepAliveConfig;
  watchdogIntervalMs: number;
  logLevel: LogLevel;
}

export interface ResolvedConfig {
  bots: ResolvedBotConfig[];
}

export interface ConfigIssue {
  path: string;
  message: string;
}

export class ConfigError extends Error {
  readonly issues: ConfigIssue[];
  constructor(issues: ConfigIssue[]);
  format(): string;
}

export interface LoadConfigOptions {
  path: string;
  env?: NodeJS.ProcessEnv;
}

export function maskToken(token: string): string;
export function toSafeConfig(config: ResolvedConfig): unknown;
export function loadConfig(options: LoadConfigOptions): ResolvedConfig;
```

| Symbol | Tham số | Trả về / Throws | Ghi chú |
| --- | --- | --- | --- |
| `loadConfig(options)` | `options.path`: đường dẫn YAML; `options.env`: nguồn env cho `${VAR}`, mặc định `process.env` | `ResolvedConfig` khi hợp lệ; throw `ConfigError` khi đọc/parse/validate lỗi | Không kết nối Discord. Gom nhiều issue vào một `ConfigError` khi có thể. |
| `maskToken(token)` | `token: string` | Chuỗi token đã che | Token rỗng (sau trim) => `<empty>`; còn lại giữ tối đa 4 ký tự đầu + `...<redacted>`. Dùng cho log/CLI/output an toàn. |
| `toSafeConfig(config)` | `config: ResolvedConfig` | Object plain đã clone sâu mức field cần thiết, `token` bị mask | Phù hợp để `JSON.stringify` hoặc in CLI; không chứa token thô. |
| `ConfigError` | `issues: ConfigIssue[]` | `Error` có `name = 'ConfigError'`, `issues`, `message` đã format | `format()` trả lại cùng định dạng với `message`. |
| `ConfigIssue` | `path`, `message` | — | `path` dùng dạng dot/bracket (`config`, `global.guild_id`, `bots[0].token`, ...). |

Không có export nào khác. Module **không** dùng thư viện validation/schema bên ngoài; validation là code thủ công trong module này.

## 4. Hành vi chi tiết

### 4.1. Quy trình `loadConfig()`

1. **Resolve path**: `configPath = path.resolve(options.path)`. Nguồn env: `options.env ?? process.env`.
2. **Đọc file**: `fs.readFileSync(configPath, 'utf8')`. Lỗi đọc file => throw `ConfigError` với 1 issue `path: 'config'`, message có đường dẫn đã resolve và `error.message`.
3. **Parse YAML**: `parseYaml(rawText)` (`yaml.parse`). `YAMLParseError` => issue `path: 'config'` có vị trí `(line X, column Y)` khi có `linePos`. Lỗi khác => issue parse YAML chung.
4. **Expand env**: `expandEnv(parsed, env, '', issues)` được gọi **trước validation**. Mọi placeholder `${NAME}` trong mọi string (kể cả nested object/array) được thay bằng `env[NAME]`. Nếu biến thiếu: push issue tại đúng path, message chứa tên biến và gợi ý định nghĩa trong env/.env; **giữ nguyên placeholder** trong giá trị (không ném ngay).
5. **Validate top-level**: phải là plain object (`typeof object`, không null, không array). Nếu không, push issue `config` và throw ngay.
6. **Unknown key top-level**: chỉ cho phép `global`, `bots`.
7. **Parse `global`** (tuỳ chọn): `null`/`undefined` được coi như vắng mặt. Nếu có nhưng không phải object => issue `global`. Nếu hợp lệ => `readSettings(..., kind: 'global')`.
8. **Parse `bots`** (bắt buộc): thiếu => issue `bots` + throw. Không phải array => issue + throw. Array rỗng => issue + throw.
9. **Parse từng bot**: phần tử không phải object => issue `bots[i]` và `continue` (vẫn kiểm tra phần tử khác). Với object hợp lệ: đọc settings kiểu bot, xác định `name` mặc định `bot-${index + 1}`, kiểm tra trùng tên/token, merge, kiểm tra required sau merge, chỉ push `ResolvedBotConfig` khi có đủ `token`, `guildId`, `voiceChannelId`.
10. **Kết quả**: nếu có issue => throw `ConfigError(issues)`. Không có issue => trả `{ bots: resolvedBots }`.

```mermaid
flowchart TD
  A[loadConfig path, env] --> B[resolve path]
  B --> C[readFileSync utf8]
  C -->|error| X[ConfigError: config read]
  C --> D[yaml.parse]
  D -->|YAMLParseError| Y[ConfigError: YAML + line/col]
  D --> E[expandEnv all strings]
  E --> F{top-level object?}
  F -->|no| Z[throw ConfigError]
  F -->|yes| G[validate global]
  G --> H[validate bots array]
  H --> I[for each bot: read/merge/check]
  I --> J{issues?}
  J -->|yes| Z
  J -->|no| K[return ResolvedConfig]
```

### 4.2. Expand biến môi trường

- Regex: `/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g` (chỉ tên biến hợp lệ kiểu shell).
- Áp dụng đệ quy cho string/array/object. Object chỉ duyệt own enumerable keys (`Object.entries`).
- Giá trị không phải string/array/object được giữ nguyên.
- Thiếu biến: issue `Missing environment variable "<NAME>" referenced as ${<NAME>}. Define it in the environment or .env before loading this config.`

### 4.3. Bảng field, mặc định, ràng buộc

#### Top-level

| Field | Bắt buộc | Kiểu | Mặc định | Ghi chú |
| --- | --- | --- | --- | --- |
| `global` | Không | object | `{}` (coi như vắng) | Chỉ chứa key được phép. |
| `bots` | Có | mảng object không rỗng | — | Thiếu/không phải array/rỗng đều là lỗi. |

#### Global / Bot (key được phép)

Global cho phép: `is_muted`, `is_deaf`, `guild_id`, `voice_channel`, `reconnect`, `keep_alive`, `watchdog_interval_ms`, `log_level`.

Bot cho phép: `name`, `token` + toàn bộ key của global.

| Field | Scope | Kiểu hợp lệ | Mặc định | Merge/validation |
| --- | --- | --- | --- | --- |
| `name` | bot | string không rỗng sau trim | `bot-${index + 1}` | Trim. Trùng tên (kể cả mặc định) => lỗi `Duplicate bot name ...`. |
| `token` | bot | string không rỗng sau trim, không placeholder | — (bắt buộc) | Trim. Kiểm tra thiếu/rỗng/placeholder/trùng. Không log/không lộ giá trị. |
| `is_muted` | global/bot | boolean | `false` | `bot ?? global ?? false`. |
| `is_deaf` | global/bot | boolean | `false` | `bot ?? global ?? false`. |
| `guild_id` | global/bot | snowflake string `/^\d{17,20}$/` | — (bắt buộc sau merge) | Phải là string đã quote. Number => lỗi có gợi ý quote. Trim trước regex. |
| `voice_channel` | global/bot | snowflake string `/^\d{17,20}$/` | — (bắt buộc sau merge) | Như `guild_id`. Chỉ hỗ trợ GuildVoice ở runtime (VoiceKeeper kiểm tra type). |
| `watchdog_interval_ms` | global/bot | integer `> 0` | `15000` | `bot ?? global ?? 15000`. |
| `log_level` | global/bot | `trace\|debug\|info\|warn\|error\|fatal` | `info` | Trim + lowercase trước khi so. |
| `reconnect` | global/bot | object | xem bên dưới | Merge theo từng field: bot -> global -> default. |
| `keep_alive` | global/bot | object | xem bên dưới | Merge theo từng field. |

#### `reconnect`

| Field | Kiểu | Mặc định | Ràng buộc |
| --- | --- | --- | --- |
| `base_delay_ms` | integer | `1000` | `> 0` |
| `max_delay_ms` | integer | `60000` | `> 0`; khi cùng object với `base_delay_ms` thì phải `>= base_delay_ms`; sau merge cũng kiểm tra lại. |
| `max_attempts` | integer | `0` | `>= 0`; `0` = vô hạn. |
| `stable_reset_ms` | integer | `60000` | `> 0` |

Key cho phép: `base_delay_ms`, `max_delay_ms`, `max_attempts`, `stable_reset_ms`.

#### `keep_alive`

| Field | Kiểu | Mặc định | Ràng buộc |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | — |

Key cho phép: `enabled`.

### 4.4. Quy tắc validation đáng chú ý

- **Strict unknown keys**: mọi object (`top-level`, `global`, `bots[i]`, `reconnect`, `keep_alive`) bị kiểm tra key lạ. Message liệt kê allowed keys đã sort.
- **Snowflake**: chỉ nhận string match `^\d{17,20}$`. Nếu là number: báo lỗi `"Discord IDs must be quoted strings to avoid precision loss..."` và gợi ý chuỗi đã quote. Nếu string sai format: báo expected regex và giá trị JSON.
- **Token placeholder**: bị từ chối khi trim+lowercase nằm trong tập `your_token_here`, `your-discord-bot-token`, `your-discord-bot-token-1`, `your-discord-bot-token-2`, `changeme`, `replace_me`, `replace-me`, `<token>`, `example`, `token_here`; hoặc bắt đầu bằng `your_` và chứa `token`; hoặc chứa `replace` và `token`; hoặc có dạng `<...>`.
- **Token/name uniqueness**: so sánh bằng giá trị đã trim/đã resolve. Duplicate token báo cả path bot trước đó; duplicate name cũng vậy.
- **Aggregate issues**: loader cố gắng gom nhiều lỗi (unknown key, thiếu env, field sai kiểu, duplicate, missing required sau merge...). Một số lỗi cấu trúc làm dừng sớm (không đọc được file, YAML sai, top-level không phải object, thiếu `bots`, `bots` không phải array/rỗng).
- **Sau merge**: vẫn có thể phát sinh lỗi `reconnect.max_delay_ms < reconnect.base_delay_ms` (ví dụ global đặt max thấp, bot đặt base cao). Lỗi này được báo tại `${botPath}.reconnect`.
- **Giá trị integer**: dùng `Number.isInteger`; boolean/number/string được mô tả rõ trong `describeType()`.

**Thứ tự ưu tiên** (cao → thấp): giá trị của bot → giá trị `global` → default trong code. `name` và `token` chỉ tồn tại ở cấp bot (không có global). `--log-level` của CLI **không** được ghi vào `ResolvedBotConfig.logLevel`; nó chỉ điều khiển root logger ở runtime, trong khi logger con của từng bot dùng `log_level` đã resolve từ config.

### 4.4.1. Ví dụ cấu hình hợp lệ

```yaml
global:
  guild_id: "123456789012345678"
  voice_channel: "234567890123456789"
  is_muted: false
  is_deaf: false
  reconnect:
    base_delay_ms: 1000
    max_delay_ms: 60000
    max_attempts: 0        # 0 = unlimited
    stable_reset_ms: 60000
  keep_alive:
    enabled: true
  watchdog_interval_ms: 15000
  log_level: info

bots:
  - name: "lobby-bot"
    token: "${DISCORD_BOT_1_TOKEN}"   # kế thừa toàn bộ global

  - name: "afk-bot"
    token: "${DISCORD_BOT_2_TOKEN}"   # kế thừa global, override các field bên dưới
    voice_channel: "345678901234567890"
    is_muted: true
    is_deaf: true
```

Với env `DISCORD_BOT_1_TOKEN` và `DISCORD_BOT_2_TOKEN` tồn tại, kết quả là `ResolvedConfig.bots` gồm 2 bot đã có đủ `name`, `token`, `guildId`, `voiceChannelId`, `reconnect`, `keepAlive`, `watchdogIntervalMs`, `logLevel`. `lobby-bot` dùng channel `234567890123456789`; `afk-bot` override channel, `isMuted` và `isDeaf`, nhưng vẫn kế thừa `reconnect`, `keepAlive`, watchdog và log level từ global.

### 4.4.2. Ví dụ lỗi tổng hợp

Ví dụ dưới đây tạo nhiều issue cùng lúc: env thiếu, unknown key, và tên bot trùng.

```yaml
global:
  guild_id: "123456789012345678"
  voice_channel: "234567890123456789"
  void_channel: "234567890123456789"   # typo

bots:
  - name: "dup"
    token: "${MISSING_TOKEN}"
  - name: "dup"
    token: "real-token-2"
```

`ConfigError.format()` sẽ có dạng (thứ tự issue theo quá trình load: expand env trước, rồi validate global, rồi từng bot):

```text
Configuration validation failed with 3 issue(s):
1. bots[0].token: Missing environment variable "MISSING_TOKEN" referenced as ${MISSING_TOKEN}. Define it in the environment or .env before loading this config.
2. global.void_channel: Unknown key "void_channel". Allowed keys: guild_id, is_deaf, is_muted, keep_alive, log_level, reconnect, voice_channel, watchdog_interval_ms.
3. bots[1].name: Duplicate bot name "dup" (also used by bots[0]). Bot names must be unique.
```

### 4.5. Redaction / output an toàn

- `maskToken("")` (hoặc whitespace) => `<empty>`.
- `maskToken("SUPER_SECRET_DISCORD_TOKEN_1234567890")` => `SUPE...<redacted>` (4 ký tự đầu).
- `maskToken("abc")` => `abc...<redacted>` (giữ tối đa độ dài thực tế, tối đa 4).
- `toSafeConfig()` trả object mới: `{ bots: [{ name, token: maskToken(...), isMuted, isDeaf, guildId, voiceChannelId, reconnect: { ... }, keepAlive: { ... }, watchdogIntervalMs, logLevel }] }`. Không copy field ngoài schema.

## 5. Tương tác

| Bên gọi | Gọi gì | Hợp đồng |
| --- | --- | --- |
| `src/cli.ts` | `loadConfig`, `maskToken`, `toSafeConfig`, `ConfigError` | CLI dùng `ConfigError.format()` cho exit code 1; in token đã mask bằng `maskToken`/`toSafeConfig`. |
| `src/index.ts` | `loadConfig`, `ConfigError` | Runtime chỉ load config khi không ở mode CLI-only; lỗi config => stderr + exit code 1. |
| `src/logger.ts` | type `LogLevel` | Logger chỉ chấp nhận level đã được config/CLI chuẩn hoá. |
| `src/bot/VoiceKeeper.ts` | type `ResolvedBotConfig` | VoiceKeeper coi config là đã resolve/đã validate (snowflake hợp lệ, reconnect hợp lệ, keepAlive/watchdog/logLevel có giá trị). |
| `src/bot/BotInstance.ts` | type `ResolvedBotConfig` | BotInstance dùng `config.token`, `reconnect.*`, guild/channel IDs; không tự validate lại. |

Module không gọi ngược vào bot/runtime/logger.

## 6. Trạng thái & lỗi

- **Không có state runtime**: module thuần hàm/object, không giữ kết nối, không có timer.
- **Kiểu lỗi chính**: `ConfigError`.
  - `name`: `ConfigError`
  - `message`: `Configuration validation failed with N issue(s):` + danh sách đánh số.
  - `format()`: cùng nội dung.
- **Lỗi được chuyển thành `ConfigError`**: không đọc được file, YAML parse error, top-level không phải object, `bots` thiếu/sai kiểu/rỗng.
- **Lỗi được gom vào `issues`**: thiếu env var, unknown key, sai kiểu, snowflake sai, token thiếu/rỗng/placeholder/trùng, name rỗng/trùng, reconnect/keep_alive sai, thiếu guild/channel sau merge, mâu thuẫn reconnect sau merge.

Ví dụ shape lỗi (minh hoạ):

```text
Configuration validation failed with 2 issue(s):
1. bots[0].guild_id: Missing required "guild_id" after merging global and bot config (quoted snowflake string).
2. bots[0].voice_channel: Missing required "voice_channel" after merging global and bot config (quoted snowflake string).
```

## 7. Ghi chú vận hành / bảo mật

- **Bí mật**: token chỉ nằm trong `ResolvedBotConfig.token` trong bộ nhớ; không ghi vào log. Khi cần hiển thị, dùng `maskToken()` / `toSafeConfig()`.
- **`.env`**: loader không tự gọi dotenv; `src/cli.ts` và `src/index.ts` tự gọi `dotenv.config({ quiet: true })` trước khi load config. Giá trị env đã có trong process **thắng** giá trị `.env`.
- **Snowflake phải là string được quote** trong YAML. Đây là lỗi cấu hình phổ biến; message lỗi có gợi ý sửa.
- **Thay đổi config cần restart** tiến trình (không có hot reload).
- **`max_attempts: 0`** nghĩa là retry vô hạn (theo cơ chế backoff/voice keeper); không phải “không retry”.
- **Unknown key bị từ chối** để bắt typo sớm (ví dụ `void_channel`).
- **Validation viết tay**: không có schema library; khi debug hãy nhìn `ConfigError.issues`.

## 8. Kiểm thử & tài liệu liên quan

- **Tests:** `tests/config.test.ts`
  - load tối thiểu + defaults.
  - override per-bot trên global.
  - báo thiếu `guild_id`/`voice_channel` sau merge.
  - từ chối token trùng, tên trùng.
  - từ chối snowflake số/sai format và có gợi ý quote.
  - từ chối unknown key.
  - expand env và báo thiếu env.
  - merge reconnect một phần.
  - từ chối `bots` rỗng.
  - `maskToken`/`toSafeConfig` không lộ token.
- **Tài liệu liên quan:** [`../configuration.md`](../configuration.md), [`../lifecycle.md`](../lifecycle.md), [`../troubleshooting.md`](../troubleshooting.md), [`../architecture.md`](../architecture.md), [`../README.md`](../README.md), [`./cli.md`](./cli.md), [`./runtime.md`](./runtime.md), [`./logger.md`](./logger.md).
