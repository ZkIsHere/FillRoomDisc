# Runtime / Entrypoint (`src/index.ts`)

## 1. Mục đích

`src/index.ts` là entrypoint production của FillRoomDisc. Nó chịu trách nhiệm:

- nạp `.env` (nếu có) trước khi đọc config;
- phân nhánh mode CLI-only (`--help`, `--check-config`, `--dry-run`) mà **không** kết nối Discord;
- load config, tạo logger gốc/per-bot, khởi động từng bot song song;
- cài signal handlers và handler lỗi process-level;
- giữ tiến trình sống khi còn bot đang chạy/retrying, hoặc thoát có kiểm soát khi tất cả bot fatal.

Module này không chứa logic Discord/voice chi tiết; nó điều phối `config`, `cli`, `logger`, `BotInstance`.

## 2. Vị trí & phụ thuộc

- **Đường dẫn:** `src/index.ts`
- **Import nội bộ:**
  - `./config.js` — `loadConfig`, `ConfigError`, type `LogLevel`.
  - `./logger.js` — `createLogger`.
  - `./cli.js` — `parseCliArgs`, `runCli`.
  - `./bot/BotInstance.js` — `BotInstance`.
  - `./bot/errors.js` — `describeError`.
- **Phụ thuộc ngoài (Node / npm):**
  - `dotenv` (`dotenv.config({ quiet: true })` ở top-level).
  - `node:path`, `node:url` — guard direct execution.
- **Được dùng bởi:** chạy trực tiếp (`node dist/index.js`, `tsx src/index.ts`), hoặc import `main()` cho test/harness.
- **Tài liệu liên quan:** [`../architecture.md`](../architecture.md), [`../lifecycle.md`](../lifecycle.md), [`./cli.md`](./cli.md), [`./config.md`](./config.md), [`./bot-instance.md`](./bot-instance.md), [`./logger.md`](./logger.md).

## 3. API công khai

```ts
export async function main(
  argv?: string[],
  env?: NodeJS.ProcessEnv,
): Promise<number>;
```

| Tham số | Mặc định | Ý nghĩa |
| --- | --- | --- |
| `argv` | `process.argv.slice(2)` | Tham số CLI. |
| `env` | `process.env` | Nguồn env cho `${VAR}` expansion và mặc định log level. |

| Kết quả | Khi nào |
| --- | --- |
| `0` | Mode CLI-only thành công (do `runCli` trả về), hoặc runtime đã khởi động xong và process sẽ ở lại. |
| `1` | Lỗi config/runtime startup hoặc tất cả bot fatal ngay sau startup. |
| `2` | Lỗi parse tham số CLI. |

`main()` được export để test có thể import module mà không tự chạy runtime (direct-execution được guard).

Hằng số nội bộ:

- `LOG_LEVELS = ['trace','debug','info','warn','error','fatal']`
- `SHUTDOWN_TIMEOUT_MS = 10_000`

## 4. Hành vi chi tiết

### 4.1. Luồng `main()`

1. **Parse argv** bằng `parseCliArgs(argv)`. Lỗi parse => `console.error("Error: <message>")` và `return 2`.
2. **Mode CLI-only**: nếu `options.help || options.checkConfig || options.dryRun` => `return runCli(argv, env)`. Không tạo logger runtime, không load config ở nhánh này, không kết nối Discord.
3. **Load config**: `loadConfig({ path: options.configPath, env })`.
   - `ConfigError` => `console.error(error.format())`, `return 1`.
   - Lỗi khác => `console.error(message)`, `return 1`.
4. **Tạo root logger**:
   - level = `normalizeLogLevel(options.logLevel ?? env.LOG_LEVEL)`.
   - base = `{ component: 'runtime' }`.
5. **Log startup**: `Starting FillRoomDisc voice runtime` với `{ botCount, configPath: path.resolve(options.configPath) }`.
6. **Tạo bot entries**: với mỗi bot config:
   - child logger: `rootLogger.child({ bot: botConfig.name, guildId: botConfig.guildId, voiceChannelId: botConfig.voiceChannelId })`.
   - gán `logger.level = botConfig.logLevel` (log level per-bot từ config).
   - tạo `new BotInstance(botConfig, { logger })`.
7. **Start song song**: `Promise.allSettled(entries.map(e => e.instance.start()))`.
   - Nếu một entry bị `rejected`: log error `Bot start rejected unexpectedly; supervisor will keep retrying where possible` kèm `{ error: describeError(reason) }`.
   - Luôn log `Bot start summary` với `{ status: entry.instance.getStatus() }`.
8. **Tổng hợp trạng thái**:
   - `fatalCount`: số bot có status `fatal`.
   - `aliveCount`: số bot không `fatal` và không `stopped`.
   - log `Startup complete` với `{ total, aliveCount, fatalCount }`.
9. **All-fatal gate**: nếu có ít nhất 1 bot và tất cả đều fatal => log error `All configured bots are in a fatal state; exiting so a supervisor can restart or alert` và `shutdown('all-bots-fatal', 1)`, rồi `return 1`.
10. **Cài signal/error handlers**: `SIGINT`, `SIGTERM` (mỗi signal dùng `process.once`), sau đó `unhandledRejection` và `uncaughtException` (dùng `process.on`).
11. **Return 0**: runtime tiếp tục sống nhờ timers/client Discord còn active.

Lưu ý thứ tự: hàm `shutdown()` và `stopAll()` được định nghĩa trước all-fatal gate; gate chạy **trước** khi đăng ký signal/process handlers. Vì vậy nếu tất cả bot fatal ngay sau startup, process thoát qua `shutdown('all-bots-fatal', 1)` mà không cần chờ signal.

Gate này chỉ được đánh giá **một lần** ngay sau startup. `src/index.ts` không có vòng kiểm tra định kỳ để phát hiện trường hợp tất cả bot trở thành fatal muộn hơn; khi đó process không tự gọi `shutdown('all-bots-fatal', ...)`. Operator nên dựa vào process supervisor và log/alert để xử lý tình huống muộn.

```mermaid
flowchart TD
  A[main argv, env] --> B{parseCliArgs ok?}
  B -->|no| C[console.error + return 2]
  B -->|yes| D{help/check/dry-run?}
  D -->|yes| E[return runCli]
  D -->|no| F[loadConfig]
  F -->|error| G[console.error + return 1]
  F -->|ok| H[create root logger]
  H --> I[create BotInstances]
  I --> J[Promise.allSettled start]
  J --> K[log summaries]
  K --> L{all fatal?}
  L -->|yes| M[shutdown all-bots-fatal, return 1]
  L -->|no| N[install handlers, return 0]
```

### 4.2. Quy tắc log level

| Nguồn | Áp dụng cho | Quy tắc |
| --- | --- | --- |
| `--log-level` CLI | Root logger | Ưu tiên cao nhất (`options.logLevel ?? env.LOG_LEVEL`). |
| `LOG_LEVEL` env | Root logger | Dùng khi không có `--log-level`. |
| Fallback | Root logger | `normalizeLogLevel(undefined)` => `info`; giá trị không hợp lệ cũng => `info`. |
| `log_level` per-bot trong config | Logger con của bot | Gán trực tiếp `logger.level = botConfig.logLevel` sau khi tạo child logger. |

Lưu ý: `normalizeLogLevel()` chỉ chấp nhận các level pino hợp lệ; mọi giá trị khác bị ép về `info`.

### 4.3. Start song song và cô lập bot

- Mỗi bot có `BotInstance` riêng, logger con riêng.
- `start()` được gọi qua `Promise.allSettled`, nên một bot reject bất thường không chặn bot khác.
- `BotInstance.start()` được thiết kế không reject (theo comment trong code), nhưng runtime vẫn phòng thủ.

### 4.4. Shutdown

`shutdown(reason, exitCode)`:

- Idempotent nhờ cờ `shuttingDown`.
- Log `Shutting down` với `{ reason, exitCode }`.
- Chạy `stopAll()` = `Promise.allSettled(entries.map(entry.instance.stop()))`.
- Đua với timeout cứng `SHUTDOWN_TIMEOUT_MS` = 10000ms (`Promise.race`).
- Log `Shutdown complete`.
- Gọi `process.exit(exitCode)`.

`stopAll()` dùng `allSettled` để một bot stop lỗi không chặn bot khác.

### 4.5. Signal và lỗi process-level

| Sự kiện | Hành vi |
| --- | --- |
| `SIGINT` | Log `Received shutdown signal` với `{ signal }`, gọi `shutdown(signal, 0)`. |
| `SIGTERM` | Như `SIGINT`. |
| `unhandledRejection` | Log `fatal` `Unhandled promise rejection; shutting down` với `{ error: describeError(reason) }`, gọi `shutdown('unhandledRejection', 1)`. |
| `uncaughtException` | Log `fatal` `Uncaught exception; shutting down` với `{ error: describeError(error) }`, gọi `shutdown('uncaughtException', 1)`. |

Signal handlers đăng ký bằng `process.once(...)`. Rejection/exception dùng `process.on(...)`.

### 4.6. Direct execution guard

Module chỉ tự chạy khi `process.argv[1]` resolve thành cùng URL với `import.meta.url`. Khi chạy trực tiếp:

- gọi `main(process.argv.slice(2), process.env)`;
- `.then(exitCode => { process.exitCode = exitCode; })`;
- `.catch(error => { console.error(\`Fatal error: ${describeError(error)}\`); process.exitCode = 1; })`.

Khi được import (ví dụ test), không tự chạy.

## 5. Tương tác

| Thành phần | Quan hệ |
| --- | --- |
| `src/cli.ts` | Runtime uỷ quyền parse/CLI-only mode. `index.ts` không tự format bảng config. |
| `src/config.ts` | Runtime load config đã resolve; không tự validate schema. |
| `src/logger.ts` | Runtime tạo root logger và child logger per bot. |
| `src/bot/BotInstance.ts` | Runtime sở hữu danh sách instance, start/stop và đọc `getStatus()`. |
| `src/bot/errors.ts` | Dùng `describeError()` cho log/rejection/exception an toàn. |

Runtime **không** tạo HTTP server, health endpoint, metrics endpoint.

## 6. Trạng thái & lỗi

- **Exit code khi parse/load lỗi:** 2 (parse), 1 (config/lỗi khác).
- **Exit code runtime bất thường:** 1 (`all-bots-fatal`, `unhandledRejection`, `uncaughtException`).
- **Exit code shutdown tín hiệu:** 0.
- **Shutdown timeout:** 10000ms; sau đó process vẫn exit theo `shutdown()`.
- **Log messages chính** (code spans):
  - `Starting FillRoomDisc voice runtime`
  - `Bot start rejected unexpectedly; supervisor will keep retrying where possible`
  - `Bot start summary`
  - `Startup complete`
  - `All configured bots are in a fatal state; exiting so a supervisor can restart or alert`
  - `Shutting down`
  - `Shutdown complete`
  - `Received shutdown signal`
  - `Unhandled promise rejection; shutting down`
  - `Uncaught exception; shutting down`

## 7. Ghi chú vận hành / bảo mật

- Không có `/health` endpoint. Giám sát dựa vào process supervisor + log JSON.
- Nếu tất cả bot fatal ngay sau startup, process thoát code 1 để supervisor (PM2/systemd/Docker/k8s) có thể restart hoặc cảnh báo.
- Nếu chỉ một phần bot fatal, process vẫn tiếp tục giữ các bot còn sống.
- Signal shutdown cố gắng dừng bot gracefully nhưng có hard timeout 10s.
- Token không được log bởi runtime; logger có redact paths và các lỗi đi qua `describeError()`.
- Đổi config cần restart process.

## 8. Kiểm thử & tài liệu liên quan

- **Tests trực tiếp:** không có `tests/index.test.ts` hoặc test runtime chuyên biệt trong repo hiện tại.
- **Bao phủ gián tiếp:** `tests/config.test.ts`, `tests/backoff.test.ts`, `tests/errors.test.ts`, `tests/silence.test.ts` bao phủ các module runtime phụ thuộc.
- **Kiểm thử thủ công an toàn:**
  - `npm run check` / `--check-config` / `--dry-run`.
  - Không chạy `npm start`/`npm run dev` trong môi trường không có intent vận hành bot thật.
- **Tài liệu liên quan:** [`../architecture.md`](../architecture.md), [`../lifecycle.md`](../lifecycle.md), [`../troubleshooting.md`](../troubleshooting.md), [`../deployment.md`](../deployment.md), [`../README.md`](../README.md), [`./cli.md`](./cli.md), [`./config.md`](./config.md), [`./bot-instance.md`](./bot-instance.md).
