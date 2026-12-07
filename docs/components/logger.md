# Logger (`src/logger.ts`)

## 1. Mục đích

`src/logger.ts` tạo logger pino chuẩn cho toàn bộ FillRoomDisc. Mục tiêu chính: log JSON có cấu trúc, có timestamp ISO, có level rõ ràng, và **redact các field token** để giảm nguy cơ lộ bí mật qua log.

Module này không tự quyết định business logic; nó cung cấp primitive logging cho runtime và các bot component.

## 2. Vị trí & phụ thuộc

- **Đường dẫn:** `src/logger.ts`
- **Import nội bộ:** `./config.js` (type `LogLevel`).
- **Phụ thuộc ngoài (npm):**
  - `pino` — `pino()` factory, `pino.stdTimeFunctions.isoTime`, type `Logger`.
- **Được dùng bởi:**
  - `src/index.ts` — tạo root logger (`component: 'runtime'`) và child logger per bot.
  - Các component bot nhận `Logger` qua constructor/options (`BotInstance`, `VoiceKeeper`).
- **Tài liệu liên quan:** [`./runtime.md`](./runtime.md), [`./config.md`](./config.md), [`./errors.md`](./errors.md), [`../troubleshooting.md`](../troubleshooting.md).

## 3. API công khai

```ts
export interface LoggerOptions {
  /** Minimum log level to emit. */
  level: LogLevel;
  /** Additional base fields included in every log record (e.g. bot name). */
  base?: Record<string, unknown>;
}

export function createLogger(options: LoggerOptions): Logger;
export type { Logger } from 'pino';
```

| Symbol | Tham số | Trả về | Ghi chú |
| --- | --- | --- | --- |
| `createLogger(options)` | `level`: mức log tối thiểu; `base`: field gắn vào mọi record | `pino.Logger` | Không cấu hình destination/file trong module; pino dùng destination mặc định (stdout) và phát JSON lines. |
| `LoggerOptions` | — | — | `base` mặc định `{}` khi không truyền. |
| `Logger` (type export) | — | — | Re-export type từ `pino` để module khác không cần import trực tiếp pino type. |

Hằng số nội bộ:

```ts
const REDACT_PATHS: string[] = ['token', '*.token', 'bots[*].token', '*.bots[*].token'];
```

## 4. Hành vi chi tiết

### 4.1. Cấu hình pino

`createLogger()` gọi:

```ts
pino({
  level: options.level,
  base: options.base ?? {},
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: REDACT_PATHS,
    censor: '[REDACTED]',
  },
});
```

Ý nghĩa:

- **`level`**: chỉ emit record từ mức này trở lên (pino level semantics: `trace` thấp nhất, `fatal` cao nhất).
- **`base`**: các field ổn định được gắn vào mọi dòng log (ví dụ `{ component: 'runtime' }`, hoặc bot context).
- **`timestamp`**: dùng `pino.stdTimeFunctions.isoTime` => timestamp ISO.
- **`redact`**: mọi field khớp path sẽ bị thay bằng chuỗi censor cố định `[REDACTED]`.

### 4.2. Redaction paths

| Path | Mục đích |
| --- | --- |
| `token` | Field `token` ở top-level object được log. |
| `*.token` | Field `token` lồng 1 cấp trong object. |
| `bots[*].token` | Token trong cấu trúc dạng config `{ bots: [{ token }] }`. |
| `*.bots[*].token` | Token trong cấu trúc lồng có `bots[]`. |

Lưu ý: redaction của pino áp dụng cho **structured fields theo path**. Nó không phải bộ lọc chuỗi toàn văn cho mọi message. Vì vậy, khi log lỗi/string có thể chứa secret, code phải dùng `describeError()`/`redactSecrets()` từ [`./errors.md`](./errors.md).

### 4.3. Hình dạng log

Pino phát JSON lines. Các field thường thấy:

- `level` — số level pino (ví dụ info/warn/error/fatal theo mapping pino).
- `time` — timestamp ISO.
- `msg` — message.
- các base field (`component`, `bot`, `guildId`, `voiceChannelId`, ...).
- object context được truyền vào call (`{ reason, error, ... }`).

Ví dụ minh hoạ (shape, không phải output cố định byte-by-byte):

```json
{"level":30,"time":"2026-01-01T00:00:00.000Z","component":"runtime","bot":"lobby-bot","guildId":"...","voiceChannelId":"...","msg":"Voice connection ready"}
```

### 4.4. Cách runtime dùng logger

`src/index.ts` tạo root logger:

```ts
const rootLogger = createLogger({
  level: normalizeLogLevel(options.logLevel ?? env.LOG_LEVEL),
  base: { component: 'runtime' },
});
```

Với mỗi bot:

```ts
const logger = rootLogger.child({
  bot: botConfig.name,
  guildId: botConfig.guildId,
  voiceChannelId: botConfig.voiceChannelId,
});
logger.level = botConfig.logLevel;
```

Điều này cho phép root level bị điều khiển bởi CLI/env, còn từng bot có level riêng từ config.

## 5. Tương tác

| Bên gọi | Cách dùng | Hợp đồng |
| --- | --- | --- |
| `src/index.ts` | `createLogger()` + `logger.child()` | Runtime quyết định level/base; logger chỉ tạo và redact. |
| `BotInstance` / `VoiceKeeper` | Nhận `Logger` đã bind context | Các component ghi log domain event; không tự tạo logger mới từ env. |
| `src/config.ts` / `src/bot/errors.ts` | Không gọi logger | Config/errors trả dữ liệu an toàn; caller quyết định log. |

## 6. Trạng thái & lỗi

- `createLogger()` không có trạng thái global ngoài instance pino trả về.
- Không throw trong trường hợp cấu hình bình thường; `level` được kỳ vọng là `LogLevel` hợp lệ (đã normalize/validate ở tầng trên).
- Nếu code log object có field `token` khớp path redact, giá trị sẽ bị thay bằng `[REDACTED]`.

## 7. Ghi chú vận hành / bảo mật

- **Không log token thô**. Dùng redaction paths cho structured data và dùng `describeError()`/`redactSecrets()` cho message lỗi/string.
- Log là JSON line, phù hợp cho thu thập bởi Docker/PM2/systemd/journald/log shipper.
- `log_level` per-bot có thể đặt `debug/trace` khi điều tra một bot cụ thể, nhưng cần chú ý volume log.
- Không có file sink/rotation trong module; nếu cần rotation, xử lý ở tầng vận hành (stdout capture, logrotate, platform logging).

## 8. Kiểm thử & tài liệu liên quan

- **Tests trực tiếp:** không có file test riêng cho logger.
- **Bao phủ gián tiếp:** các module dùng logger được test theo hành vi riêng; redaction chuỗi lỗi được test trong `tests/errors.test.ts`.
- **Kiểm thử thủ công an toàn:** chạy với `--check-config`/`--dry-run` không phát log runtime; runtime thật (không khuyến nghị khi không có mục đích) sẽ emit JSON logs.
- **Tài liệu liên quan:** [`../troubleshooting.md`](../troubleshooting.md), [`../configuration.md`](../configuration.md), [`../README.md`](../README.md), [`./runtime.md`](./runtime.md), [`./config.md`](./config.md), [`./errors.md`](./errors.md).
