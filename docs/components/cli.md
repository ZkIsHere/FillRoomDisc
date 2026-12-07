# CLI (`src/cli.ts`)

## 1. Mục đích

`src/cli.ts` cung cấp lớp bootstrap/CLI cho FillRoomDisc: parse tham số dòng lệnh, in usage, kiểm tra cấu hình (`--check-config`), in cấu hình đã resolve nhưng đã redaction (`--dry-run`), và trả về exit code. Module này **không** kết nối Discord.

Nó được dùng theo hai cách: được `src/index.ts` uỷ quyền cho các mode CLI-only, và có thể chạy trực tiếp như một script (`tsx src/cli.ts ...`).

## 2. Vị trí & phụ thuộc

- **Đường dẫn:** `src/cli.ts`
- **Import nội bộ:**
  - `./config.js` — `loadConfig`, `maskToken`, `toSafeConfig`, `ConfigError`, và các type `LogLevel`, `ResolvedConfig`.
- **Phụ thuộc ngoài (Node / npm):**
  - `dotenv` — `dotenv.config({ quiet: true })` chạy ở top-level module để nạp `.env` nếu có.
  - `node:path` (`path.resolve`) và `node:url` (`pathToFileURL`) — guard chạy trực tiếp.
- **Được dùng bởi:**
  - `src/index.ts` — import `parseCliArgs`, `runCli` để xử lý mode CLI-only và nhận `options`.
- **Tài liệu liên quan:** [`../configuration.md`](../configuration.md), [`./config.md`](./config.md), [`./runtime.md`](./runtime.md).

## 3. API công khai

```ts
export interface CliOptions {
  /** Path to the YAML config file. Defaults to "config/config.yaml". */
  configPath: string;
  /** When true, validate config and print a summary, then exit. */
  checkConfig: boolean;
  /** When true, load and print the fully resolved redacted config, then exit. */
  dryRun: boolean;
  /** Optional log-level override from the command line. */
  logLevel?: LogLevel;
  /** When true, print usage information. */
  help: boolean;
}

export function parseCliArgs(argv: string[]): CliOptions;
export function printSafeConfig(config: ResolvedConfig): void;
export async function runCli(argv: string[], env?: NodeJS.ProcessEnv): Promise<number>;
```

| Symbol | Tham số | Trả về / Throws | Ghi chú |
| --- | --- | --- | --- |
| `parseCliArgs(argv)` | `argv`: mảng tham số (thường `process.argv.slice(2)`) | `CliOptions`; throw `Error` khi arg sai/thiếu giá trị/unknown | Hỗ trợ dạng `--flag value` và `--flag=value`. |
| `printSafeConfig(config)` | `config: ResolvedConfig` đã resolve | `void` (in ra stdout) | In `Bots: <n>` và bảng có token đã mask. |
| `runCli(argv, env?)` | `argv`; `env` mặc định `process.env` | `Promise<number>` exit code; **không** gọi `process.exit()` | Exit code: `0` thành công/help/check/dry-run ok; `1` lỗi config/validation/load; `2` lỗi tham số hoặc không có mode rõ ràng. |

Các hàm/type không export: `usage()`, `formatBotTable()`, `printResolvedConfigJson()`, `main()` (entrypoint local), `VALID_LOG_LEVELS`.

## 4. Hành vi chi tiết

### 4.1. Cú pháp tham số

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

Quy tắc parse (`parseCliArgs`):

| Input | Hành vi |
| --- | --- |
| `--help` hoặc `-h` | `help = true` |
| `--check-config` | `checkConfig = true` |
| `--dry-run` | `dryRun = true` |
| `--config <path>` | Lấy phần tử argv tiếp theo làm path. |
| `--config=<path>` | Lấy phần sau dấu `=` làm path. |
| `--log-level <level>` | Lấy phần tử argv tiếp theo, trim + lowercase, validate. |
| `--log-level=<level>` | Lấy phần sau dấu `=`, trim + lowercase, validate. |
| Arg khác | Throw `Error("Unknown argument: ...")` |

Validation:

- Thiếu giá trị `--config` (hoặc value rỗng sau trim): `Error('Missing value for --config. Usage: --config <path>')`.
- Thiếu giá trị `--log-level`: `Error('Missing value for --log-level. Usage: --log-level <level>')`.
- `--log-level` không hợp lệ: `Error(\`Invalid --log-level "${value}". Expected one of: trace, debug, info, warn, error, fatal\`)`.

Giá trị mặc định:

- `configPath`: `config/config.yaml`
- `checkConfig`: `false`
- `dryRun`: `false`
- `help`: `false`
- `logLevel`: `undefined`

### 4.2. Exit code và luồng `runCli()`

| Tình huống | Output | Exit code |
| --- | --- | --- |
| Parse arg lỗi | `stderr`: `Error: <message>`, dòng trống, usage | `2` |
| `--help` | `stdout`: usage | `0` |
| `--check-config` và config hợp lệ | `stdout`: `Config OK: <n> bot(s)`, dòng trống, bảng redacted | `0` |
| `--dry-run` và config hợp lệ | `stdout`: JSON redacted (pretty 2 spaces) | `0` |
| `--check-config --dry-run` cùng lúc, config hợp lệ | `stdout`: dòng `Config OK...`, dòng trống, bảng, dòng trống, `Resolved config (redacted):`, rồi JSON | `0` |
| `--check-config`/`--dry-run` nhưng config lỗi (`ConfigError`) | `stderr`: `error.format()` | `1` |
| `--check-config`/`--dry-run` nhưng lỗi khác | `stderr`: `Error: <message>` | `1` |
| Không có `--help/--check-config/--dry-run` | `stdout`: usage | `2` |

Ghi chú: `runCli()` **không** gọi `process.exit()`. Khi chạy trực tiếp, `main()` của CLI đặt `process.exitCode = exitCode`.

### 4.3. `--check-config` output

`printSafeConfig()` in:

1. `Bots: <count>`
2. Bảng ASCII có cột: `Name`, `Guild ID`, `Voice Channel`, `Mute`, `Deaf`, `Log Level`, `Token`.
3. Cột `Token` luôn là giá trị từ `maskToken(bot.token)`.
4. Độ rộng cột được tính theo header và dữ liệu; phân tách cột bằng 2 dấu cách; có dòng gạch ngang `-`.

### 4.4. `--dry-run` output

`printResolvedConfigJson()` in `JSON.stringify(toSafeConfig(config), null, 2)`. Cấu trúc gồm `bots[]` với các field đã resolve (`name`, `token` đã mask, `isMuted`, `isDeaf`, `guildId`, `voiceChannelId`, `reconnect`, `keepAlive`, `watchdogIntervalMs`, `logLevel`).

### 4.5. Đường dẫn config

- Mặc định: `config/config.yaml`.
- Giá trị từ `--config` được truyền nguyên vào `loadConfig({ path: options.configPath, env })`.
- `loadConfig()` tự `path.resolve(options.path)`, nên đường dẫn tương đối được resolve theo current working directory của process.
- Khi parse lỗi `--config` thiếu giá trị, message có hướng dẫn `--config <path>`.

### 4.6. Nạp `.env`

`src/cli.ts` gọi `dotenv.config({ quiet: true })` ở top-level module. Điều này có hiệu lực khi module được import/chạy trực tiếp: biến đã có trong environment thật giữ nguyên; `.env` chỉ điền biến còn thiếu. `loadConfig()` nhận `env` (mặc định `process.env`) để expand `${VAR}`.

## 5. Tương tác

| Bên gọi | Gọi gì | Hợp đồng |
| --- | --- | --- |
| `src/index.ts` | `parseCliArgs(argv)` | Dùng để biết có phải mode CLI-only hay không và lấy `logLevel`/`configPath`. Nếu parse lỗi, runtime tự in lỗi + trả code 2. |
| `src/index.ts` | `runCli(argv, env)` | Chỉ gọi khi `help || checkConfig || dryRun`; runtime không kết nối Discord trong các mode này. |
| `src/cli.ts` | `config.loadConfig()` | Nhận config đã resolve hoặc `ConfigError`. |
| `src/cli.ts` | `config.maskToken()/toSafeConfig()` | Không bao giờ in token thô. |

CLI không gọi `BotInstance`, `VoiceKeeper`, logger runtime, hay Discord client.

## 6. Trạng thái & lỗi

- **Không có state runtime dài hạn**. Mỗi lần gọi `runCli()` parse argv mới và load config mới.
- **Exit code:** `0`, `1`, `2` như bảng trên.
- **Lỗi tham số**: throw `Error` trong `parseCliArgs()`, được `runCli()` chuyển thành exit code 2.
- **Lỗi config**: `ConfigError` => exit code 1, stderr là `error.format()`.
- **Lỗi khác khi load/check/dry-run**: exit code 1, stderr `Error: <message>`.

Không có log pino JSON trong CLI; output là text/JSON thân thiện cho terminal.

## 7. Ghi chú vận hành / bảo mật

- `--check-config` và `--dry-run` là đường an toàn để kiểm tra config trước khi chạy runtime.
- Token luôn được redaction (`SUPE...<redacted>` hoặc `<empty>`). Không có chế độ nào in token thô.
- `--log-level` được parse ở CLI nhưng chỉ có hiệu lực ở runtime (`src/index.ts`) cho root logger; `--check-config/--dry-run` không phát log pino.
- `runCli()` không `process.exit()`, nên có thể được gọi như hàm thư viện; script trực tiếp mới gán `process.exitCode`.
- Dùng `--config` để trỏ tới file khác; nếu không có, mặc định là `config/config.yaml` (tương đối theo CWD).

## 8. Kiểm thử & tài liệu liên quan

- **Tests trực tiếp:** không có file test riêng cho CLI trong `tests/` hiện tại. Hành vi parse/load/format được bao phủ gián tiếp bởi `tests/config.test.ts` (logic config) và kiểm thử thủ công qua command.
- **Kiểm thử thủ công an toàn:**
  - `npm run check` (tương đương check config).
  - `tsx src/cli.ts --check-config --config config/config.yaml`
  - `tsx src/cli.ts --dry-run --config config/config.example.yaml` (cần env phù hợp hoặc mong đợi lỗi env rõ ràng).
- **Tài liệu liên quan:** [`../configuration.md`](../configuration.md), [`../troubleshooting.md`](../troubleshooting.md), [`../README.md`](../README.md), [`./config.md`](./config.md), [`./runtime.md`](./runtime.md).
