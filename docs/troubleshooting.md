# Xử lý sự cố (Troubleshooting)

Tài liệu này là runbook thực tế để chẩn đoán và xử lý các lỗi thường gặp của FillRoomDisc. Ứng dụng là tiến trình Node.js chạy dài, **không có HTTP server, không có endpoint `/health`, không có metrics**; observability duy nhất là log JSON (pino) ghi ra stdout/stderr.

Xem thêm: [Cấu hình](./configuration.md), [Vòng đời runtime](./lifecycle.md), [Kiến trúc](./architecture.md), [Triển khai](./deployment.md), [Phát triển](./development.md).

## 0. Checklist chẩn đoán nhanh

1. Xác nhận phiên bản Node: `node -v` (yêu cầu `>= 20`).
2. Xác nhận file cấu hình đúng đường dẫn và YAML hợp lệ.
3. Chạy kiểm tra cấu hình (không kết nối Discord):
   ```powershell
   # PowerShell: đặt env tạm cho phiên shell hiện tại (dummy/real token)
   $env:DISCORD_BOT_1_TOKEN='...'
   $env:DISCORD_BOT_2_TOKEN='...'
   npx tsx src/cli.ts --check-config --config config/config.yaml
   ```
4. Xem cấu hình đã resolve (đã redact token): thêm `--dry-run`.
5. Chạy với log chi tiết: `--log-level debug` hoặc đặt `global.log_level: debug` trong config.
6. Đọc log JSON và tìm trường `level`, `msg`, `bot`, `guildId`, `voiceChannelId`, `error`, `reason`, `attempt`, `delayMs`.
7. Kiểm tra bot token, bot đã ở trong guild chưa, quyền `ViewChannel` + `Connect`, kênh đích có phải voice channel thường không, kênh có bị full không.
8. Nếu process thoát với mã 1, xem log cuối: lỗi config, login fatal, hoặc "All configured bots are in a fatal state...".

## 1. Cách đọc log và tăng mức chi tiết

### Định dạng log
- Logger dùng `pino`, output là JSON một dòng/record, có timestamp ISO (`timestamp`).
- Các field nhạy cảm dạng token bị redact theo đường dẫn như `token`, `*.token`, `bots[*].token` (giá trị thay bằng `[REDACTED]` ở log object). Ngoài ra, thông báo lỗi text cũng được lọc bằng `redactSecrets()`.
- Các field thường gặp: `component` (`runtime`), `bot`, `guildId`, `voiceChannelId`, `status`, `reason`, `attempt`, `delayMs`, `error`.

### Tăng log level
- CLI (ưu tiên khi debug nhanh): `--log-level debug` (hoặc `trace`).
- Config: `global.log_level` hoặc `bots[].log_level` (mỗi bot có logger riêng, level được set theo config bot).
- Giá trị hợp lệ: `trace|debug|info|warn|error|fatal`.

Ví dụ:
```powershell
npx tsx src/index.ts --config config/config.yaml --log-level debug
```

### Lệnh chẩn đoán an toàn (không kết nối Discord)
- `--help`: in usage, exit 0.
- `--check-config`: load + validate config, in summary đã redact token, exit 0 nếu OK.
- `--dry-run`: in JSON config đã resolve và redact token (`toSafeConfig()`), exit 0 nếu OK.
- Có thể kết hợp `--check-config --dry-run`.

Output `--help` thực tế:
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

Output `--check-config` thành công (token được mask dạng `DUMM...<redacted>`):
```text
Config OK: 2 bot(s)

Bots: 2
Name       Guild ID            Voice Channel       Mute   Deaf   Log Level  Token            
---------  ------------------  ------------------  -----  -----  ---------  -----------------
lobby-bot  123456789012345678  234567890123456789  false  false  info       DUMM...<redacted>
afk-bot    123456789012345678  345678901234567890  true   true   info       DUMM...<redacted>
```

## 2. Lỗi cấu hình / khởi động

### 2.1. Không tìm thấy file config
**Triệu chứng**
- Process thoát mã 1.
- Log/stderr có lỗi dạng: `Unable to read config file "..." ...`

**Nguyên nhân**
- Sai đường dẫn `--config`.
- Chạy từ working directory khác và dùng đường dẫn tương đối không còn đúng.
- File `config/config.yaml` chưa được tạo từ mẫu.

**Cách kiểm tra**
```powershell
Test-Path .\config\config.yaml
npx tsx src/cli.ts --check-config --config config/config.yaml
```

**Cách khắc phục**
- Tạo config: copy `config/config.example.yaml` thành `config/config.yaml`.
- Truyền đúng `--config <path>`.
- Với systemd/pm2, đảm bảo `WorkingDirectory`/`cwd` đúng (xem [deployment](./deployment.md)).

### 2.2. YAML sai cú pháp
**Triệu chứng**
- Lỗi `Configuration validation failed...` hoặc message: `Invalid YAML in "..." (line X, column Y): ...`

**Nguyên nhân**
- Thụt lề sai, thiếu dấu `:`, dùng tab sai ngữ cảnh, quote không đóng.

**Cách kiểm tra**
- Mở file tại đúng line/column trong thông báo.
- Chạy `--check-config` để lấy lỗi parse có vị trí.

**Cách khắc phục**
- Sửa YAML tại vị trí báo lỗi. Dùng khoảng trắng 2 space cho thụt lề.
- Bắt đầu từ `config/config.example.yaml` nếu file bị hỏng nặng.

### 2.3. Validation thất bại (nhiều lỗi cùng lúc)
**Triệu chứng**
- Exit code 1.
- Stderr có dạng:
  ```text
  Configuration validation failed with N issue(s):
  1. <path>: <message>
  2. <path>: <message>
  ```

**Nguyên nhân**
- Config thiếu field bắt buộc, sai kiểu, sai giá trị, có key không biết, token trùng/placeholder, env thiếu...

**Cách kiểm tra**
- Đọc từng issue theo `path` (ví dụ `bots[0].token`, `global.guild_id`).
- Sửa hết các issue rồi chạy lại `--check-config`.

**Cách khắc phục**
- Áp dụng theo từng message. Validator gom lỗi (aggregated) nên sửa theo batch giúp tiết kiệm vòng lặp.

### 2.4. Thiếu biến môi trường (`${ENV_VAR}`)
**Triệu chứng**
- Issue kiểu: `Missing environment variable "DISCORD_BOT_1_TOKEN" referenced as ${DISCORD_BOT_1_TOKEN}. Define it in the environment or .env before loading this config.`

**Nguyên nhân**
- Biến chưa được export trong shell/service.
- File `.env` thiếu hoặc nằm sai working directory.
- Tên biến trong YAML không khớp.

**Cách kiểm tra**
```powershell
echo $env:DISCORD_BOT_1_TOKEN
npx tsx src/cli.ts --check-config --config config/config.yaml
```

**Cách khắc phục**
- Đặt biến trong `.env` (được auto-load bởi `src/index.ts` và `src/cli.ts`) hoặc export trong môi trường thực.
- **Quy tắc ưu tiên:** biến môi trường thực đã có sẽ thắng giá trị trong `.env` (`dotenv` không override). `.env` chỉ điền biến còn thiếu.
- Đảm bảo process chạy với working directory chứa `.env` mong muốn.

### 2.5. Token placeholder
**Triệu chứng**
- Issue: `Token looks like a placeholder; provide a real Discord bot token (or a ${ENV_VAR} reference).`

**Nguyên nhân**
- Dùng giá trị mẫu như `your_token_here`, `your-discord-bot-token-1`, `<token>`, `changeme`...

**Cách kiểm tra**
- Tìm token trong config/.env.

**Cách khắc phục**
- Dùng token bot thật từ Discord Developer Portal.
- Khuyến nghị đặt token trong `.env` và tham chiếu `${DISCORD_BOT_1_TOKEN}` trong YAML.

### 2.6. Token trùng / tên bot trùng
**Triệu chứng**
- `Duplicate token detected (also used by bots[0]). Each bot must use a unique token.`
- `Duplicate bot name "..." (also used by bots[0]). Bot names must be unique.`

**Nguyên nhân**
- Copy/paste block bot nhưng quên đổi token/name.

**Cách kiểm tra**
- So sánh `bots[].name` và `bots[].token` (hoặc biến env được tham chiếu).

**Cách khắc phục**
- Mỗi bot phải có token Discord riêng.
- Đặt `name` duy nhất; nếu bỏ trống, tên mặc định là `bot-1`, `bot-2`...

### 2.7. ID không được quote (mất độ chính xác số)
**Triệu chứng**
- Issue như: `Discord IDs must be quoted strings to avoid precision loss. Got numeric value 123456789012345678; change it to "123456789012345678" (quoted) in YAML.`

**Nguyên nhân**
- YAML parse snowflake thành số; số nguyên lớn có thể mất độ chính xác.

**Cách kiểm tra**
- Tìm `guild_id`/`voice_channel` không có dấu ngoặc kép.

**Cách khắc phục**
- Quote ID: `"123456789012345678"`.
- ID hợp lệ phải match `/^\d{17,20}$/`.

### 2.8. Key không hợp lệ (ví dụ `void_channel`)
**Triệu chứng**
- Issue: `Unknown key "void_channel". Allowed keys: ...`

**Nguyên nhân**
- Gõ sai tên field. Trường đúng là `voice_channel`.

**Cách kiểm tra**
- Đối chiếu với `config/config.example.yaml` và [configuration](./configuration.md).

**Cách khắc phục**
- Đổi sang key đúng (`voice_channel`). Schema config là strict (unknown key bị reject) để tránh typo âm thầm.

### 2.9. Các lỗi validation khác hay gặp
- `Missing required "token"` / token rỗng.
- `Missing required "guild_id" after merging global and bot config ...`
- `Missing required "voice_channel" after merging global and bot config ...`
- `Expected a boolean, got ...`
- `Expected an integer number, got ...`
- `Expected an integer > 0, got ...` (ví dụ `base_delay_ms`, `max_delay_ms`, `stable_reset_ms`, `watchdog_interval_ms`)
- `max_delay_ms (...) must be >= base_delay_ms (...)` (hoặc lỗi tương tự sau merge)
- `Expected one of trace, debug, info, warn, error, fatal, got ...`
- `Top-level config must be an object...` / `Expected a non-empty array...` cho `bots`

**Khắc phục chung:** sửa đúng kiểu/giá trị theo message, chạy lại `--check-config`.


## 3. Lỗi đăng nhập / token / quyền Discord

### 3.1. Token không hợp lệ / thiếu token
**Triệu chứng**
- Log warn: `Login failed; retrying with backoff` với `error` chứa `TokenInvalid`/`TokenMissing`/HTTP 401.
- Sau đó bot bị đánh dấu fatal: `Fatal login error; not retrying this bot: ...`
- Bot status chuyển `fatal`; process có thể thoát 1 nếu tất cả bot fatal.

**Nguyên nhân**
- Token sai, bị reset/regenerate, copy thiếu ký tự.
- Dùng token không phải bot token.
- Token bị revoke.

**Cách kiểm tra**
- Chạy `--check-config` để chắc config load đúng (nhưng check-config không gọi Discord).
- Kiểm tra token trong Discord Developer Portal > Bot.
- Bật `--log-level debug` và xem `error` đã được redact (không chứa token thô).

**Cách khắc phục**
- Tạo/copy lại bot token mới, cập nhật `.env`, restart process.
- Chỉ dùng bot token. **Không dùng self-bot/user token** (vi phạm Discord ToS).

### 3.2. Disallowed intents / close code 4014, 4004
**Triệu chứng**
- `error` chứa `DisallowedIntents` hoặc close code `4014`.
- Close code `4004` (authentication failed) cũng là fatal.

**Nguyên nhân**
- 4014: ứng dụng/bot bị cấu hình sai hoặc môi trường Discord từ chối intent được yêu cầu.
- 4004: token không hợp lệ khi gateway handshake.

**Cách kiểm tra**
- Xem log `Gateway shard ... disconnected with fatal close code ...` hoặc lỗi login fatal.
- Xác nhận code chỉ dùng intents không đặc quyền: `Guilds` và `GuildVoiceStates`.

**Cách khắc phục**
- Kiểm tra lại token đúng ứng dụng.
- Kiểm tra Bot settings trong Developer Portal. (FillRoomDisc **không** cần privileged intents `MESSAGE CONTENT`, `GUILD_MEMBERS`, `PRESENCE`.)
- Nếu token bị reset, cập nhật và restart.

### 3.3. Bot không ở trong guild / không resolve được guild
**Triệu chứng**
- Log warn: `Unable to resolve guild; will retry` (reason `guild-unavailable`).

**Nguyên nhân**
- Bot chưa được invite vào guild.
- `guild_id` sai.
- Sự cố mạng/API tạm thời.

**Cách kiểm tra**
- Xác nhận bot có trong server.
- Xác nhận `guild_id` (snowflake 17-20 chữ số, đã quote).

**Cách khắc phục**
- Invite bot với scope `bot` và permissions tối thiểu `1049600` (`ViewChannel` + `Connect`).
- Sửa `guild_id` nếu sai.

### 3.4. Thiếu quyền ViewChannel / Connect
**Triệu chứng**
- Log error: `Missing voice permissions (ViewChannel, Connect). Grant them to the bot; will retry.` (có thể chỉ thiếu một quyền).

**Nguyên nhân**
- Role/bot thiếu quyền ở guild hoặc bị overwrite deny ở channel.

**Cách kiểm tra**
- Kiểm tra permission bot trên đúng voice channel mục tiêu.
- Dùng `--log-level debug` để xem ngữ cảnh `guildId`/`voiceChannelId`.

**Cách khắc phục**
- Cấp `ViewChannel` và `Connect` cho bot tại channel/guild.
- Bot sẽ tự retry (backoff), không cần restart sau khi sửa quyền; nhưng nên theo dõi log để xác nhận đã vào kênh.

### 3.5. Kênh đích không phải voice channel / Stage channel không hỗ trợ
**Triệu chứng**
- Log fatal: `Channel <id> is not a voice channel (type=...). voice_channel must point to a ChannelType.GuildVoice channel.`

**Nguyên nhân**
- `voice_channel` trỏ tới text/announcement/category/forum/stage channel.
- FillRoomDisc chỉ hỗ trợ `ChannelType.GuildVoice`.

**Cách kiểm tra**
- Kiểm tra loại channel trong Discord và ID trong config.

**Cách khắc phục**
- Đổi `voice_channel` sang ID của voice channel thường (GuildVoice).
- Nếu cần Stage channel: hiện **không được hỗ trợ**.

### 3.6. Channel không tồn tại / bị xóa (Unknown Channel 10003)
**Triệu chứng**
- Khi resolve channel: `Voice channel <id> does not exist (Unknown Channel). Fix voice_channel in the config.` (fatal)
- Khi channel bị xóa lúc đang chạy: `Target voice channel <id> was deleted; this bot cannot continue. Update voice_channel and restart.` (fatal)

**Nguyên nhân**
- ID sai.
- Channel đã bị xóa.

**Cách kiểm tra**
- Xác nhận channel còn tồn tại và bot nhìn thấy được.

**Cách khắc phục**
- Cập nhật `voice_channel` trong config và restart process.

### 3.7. Guild unavailable
**Triệu chứng**
- Log warn: `Target guild is unavailable; retries will continue`

**Nguyên nhân**
- Discord outage/guild tạm unavailable.

**Cách kiểm tra**
- Kiểm tra trạng thái Discord và log tiếp theo.

**Cách khắc phục**
- Không cần thao tác ngay; runtime sẽ tiếp tục retry. Nếu kéo dài, kiểm tra mạng/DNS/firewall outbound.

### 3.8. Kênh voice đầy (channel full)
**Triệu chứng**
- Bot connect rồi bị drop/retry liên tục; có thể thấy lỗi từ voice connection/state khác nhau tùy Discord.
- Bot khác vào được kênh ít người hơn.

**Nguyên nhân**
- Voice channel có user limit và đã đầy. **Bot cũng tính vào giới hạn người dùng của kênh.**

**Cách kiểm tra**
- Kiểm tra user limit của channel và số bot đang cấu hình.
- Tạm test với channel không giới hạn.

**Cách khắc phục**
- Tăng user limit hoặc giảm số bot trỏ vào cùng channel.
- Phân bổ bot sang channel khác.

## 4. Lỗi kết nối voice / reconnect / vòng lặp restart

### 4.1. Voice connect rồi rớt lặp lại
**Triệu chứng**
- Các log warn: `Voice connection disconnected; scheduling reconnect`, `Voice connection destroyed; scheduling reconnect`, `Voice connection error; scheduling reconnect`.
- `Scheduling voice reconnect` với `attempt` và `delayMs`.

**Nguyên nhân**
- Mạng không ổn định/NAT/UDP issues.
- Discord voice server restart/move.
- Bot bị move/kick khỏi channel.

**Cách kiểm tra**
- Bật `--log-level debug`.
- Quan sát chuỗi `reason` (`voice-disconnected`, `voice-error`, `watchdog-connection-not-ready`, `watchdog-not-in-channel`).

**Cách khắc phục**
- Kiểm tra mạng outbound tới Discord (UDP/443/TCP theo hạ tầng Discord). Không cần mở inbound port cho ứng dụng.
- Để watchdog/backoff tự phục hồi. Nếu quá thường xuyên, kiểm tra packet loss/VPS.

### 4.2. Watchdog reconnect
**Triệu chứng**
- Debug: `Watchdog: voice connection not ready`
- Debug: `Watchdog: bot is not in the target voice channel`
- Debug: `Watchdog: connection attempt in progress`
- Debug: `Watchdog: voice connection healthy`

**Nguyên nhân**
- Watchdog (`watchdog_interval_ms`, mặc định 15000ms) phát hiện connection không Ready hoặc bot không còn ở đúng channel.

**Cách kiểm tra**
- Bật debug và theo dõi nhịp watchdog.

**Cách khắc phục**
- Đây là cơ chế tự phục hồi bình thường. Nếu lặp liên tục, xử lý nguyên nhân gốc (mạng, quyền, channel full, bị move/kick).

### 4.3. Hết số lần retry (`max_attempts`)
**Triệu chứng**
- Log error: `Voice reconnect attempts exhausted after N attempt(s). Increase reconnect.max_attempts or fix the underlying issue.`
- Bot chuyển fatal.

**Nguyên nhân**
- `reconnect.max_attempts` > 0 và số lần retry đã vượt giới hạn.
- `max_attempts` áp dụng cho cả login và voice retry (theo cấu hình bot/backoff được dùng ở cả hai luồng).

**Cách kiểm tra**
- Kiểm tra `reconnect.max_attempts` trong config đã resolve (`--dry-run`).

**Cách khắc phục**
- Đặt `reconnect.max_attempts: 0` để retry vô hạn (mặc định).
- Hoặc tăng giới hạn và sửa nguyên nhân gốc (mạng/quyền/channel).

### 4.4. Tất cả bot fatal, process thoát mã 1
**Triệu chứng**
- Log error: `All configured bots are in a fatal state; exiting so a supervisor can restart or alert`
- Exit code 1.

**Nguyên nhân**
- Mọi bot đều fatal (token sai, channel sai/đã xóa, hết retry, close code fatal...).

**Cách kiểm tra**
- Xem log từng bot trước đó (`bot` field) để tìm lỗi gốc.

**Cách khắc phục**
- Sửa cấu hình/nguyên nhân gốc.
- Dùng supervisor (systemd/pm2) để restart, nhưng phải sửa root cause để tránh restart loop.

### 4.5. Process restart loop (systemd/pm2)
**Triệu chứng**
- Service liên tục restart.

**Nguyên nhân**
- Config sai khiến thoát mã 1 ngay khi khởi động.
- Tất cả bot fatal.
- Crash do uncaught exception/unhandled rejection (runtime sẽ log fatal rồi shutdown exit 1).

**Cách kiểm tra**
- `journalctl -u fillroomdisc -n 200 --no-pager`
- `pm2 logs fillroomdisc --lines 200`
- Chạy thủ công: `node dist/index.js --config config/config.yaml`

**Cách khắc phục**
- Sửa config và chạy `npm run check` trước khi restart service.
- Nếu do lỗi runtime không mong muốn, thu thập log + bước tái hiện và báo bug (xem [development](./development.md)).

## 5. Lỗi DAVE / mã hóa voice / Opus

### 5.1. `no valid encryption package is installed`
**Triệu chứng**
- Lỗi khi join/play voice có nội dung kiểu `no valid encryption package is installed`.

**Nguyên nhân**
- Thiếu package mã hóa voice được `@discordjs/voice` dùng.
- Cài dependency không đầy đủ.

**Cách kiểm tra**
```powershell
npm ls @noble/ciphers @snazzah/davey opusscript @discordjs/voice
```

**Cách khắc phục**
- Cài lại dependency: `npm ci` (khuyến nghị) hoặc `npm install`.
- Đảm bảo có `@noble/ciphers` và `@snazzah/davey` (DAVE/E2E voice encryption) và `opusscript`.
- Không dùng `@discordjs/opus` trong project này (đã tránh native build issue); không cần cài thêm.

### 5.2. Lỗi liên quan `@snazzah/davey` / native prebuilt
**Triệu chứng**
- Lỗi khi require/import `@snazzah/davey`, hoặc lỗi tải binary/prebuilt.

**Nguyên nhân**
- Nền tảng/Node version không có prebuilt tương thích.
- Môi trường cài đặt bị thiếu file.

**Cách kiểm tra**
- Xác nhận Node >= 20.
- Xóa `node_modules` và cài lại bằng `npm ci`.

**Cách khắc phục**
- Dùng Node LTS >= 20.
- Trên Linux, đảm bảo môi trường cơ bản ổn định (`ca-certificates`, quyền ghi thư mục). Nếu package cần prebuilt download, đảm bảo có mạng khi cài.
- Không tự vá logic runtime; nếu mismatch dependency, cập nhật lockfile/deps theo quy trình dev.

### 5.3. Lỗi Opus (`opusscript`)
**Triệu chứng**
- Lỗi encode/decode/playback liên quan opus.

**Nguyên nhân**
- Dependency hỏng/cài thiếu.
- Hiếm gặp: môi trường Node bất thường.

**Cách kiểm tra**
- `npm ls opusscript`
- Chạy `npm test` (test `SilenceStream` vẫn pass không đảm bảo voice thật, nhưng xác nhận module cơ bản).

**Cách khắc phục**
- `npm ci` lại.
- Xác nhận không xóa `opusscript` khỏi dependencies.

## 6. Lỗi mạng / login tạm thời / rate limit

### 6.1. Lỗi mạng tạm thời
**Triệu chứng**
- `Login failed; retrying with backoff` với lỗi như `ECONNRESET`, `ETIMEDOUT`, `fetch failed`...
- Voice reconnect có backoff.

**Nguyên nhân**
- Mạng VPS không ổn định, DNS, firewall outbound, Discord tạm thời lỗi.

**Cách kiểm tra**
- Kiểm tra kết nối outbound Internet/DNS.
- Xem `attempt`/`delayMs` trong log.

**Cách khắc phục**
- Để runtime tự retry (backoff có jitter +/-20%, cap ở `max_delay_ms`).
- Nếu bị giới hạn `max_attempts`, cân nhắc đặt `0` (unlimited).

### 6.2. Discord rate limit / lỗi server-side
**Triệu chứng**
- Lỗi HTTP 429/5xx trong log.

**Nguyên nhân**
- Gọi API nhiều hoặc Discord sự cố.

**Cách kiểm tra**
- Xem `error` trong log.

**Cách khắc phục**
- Runtime đã có backoff cho login/voice retry. Tránh restart loop quá nhanh từ supervisor; đặt `RestartSec`/`restart_delay` hợp lý.
- Không chạy nhiều process cùng config trùng bot token.

### 6.3. Đồng hồ hệ thống / TLS
**Triệu chứng**
- Lỗi TLS/handshake bất thường.

**Nguyên nhân**
- Clock sai lệch lớn.

**Cách kiểm tra**
```bash
timedatectl status
```

**Cách khắc phục**
- Bật NTP/time sync trên VPS.

## 7. Mute/Deaf/Keep-alive không như kỳ vọng

### 7.1. `is_muted` / `is_deaf` không đổi ngay
**Triệu chứng**
- Đã sửa config nhưng bot vẫn giữ trạng thái mute/deaf cũ.

**Nguyên nhân**
- `is_muted`/`is_deaf` chỉ được áp dụng khi join voice (`selfMute`/`selfDeaf` trong `joinVoiceChannel`). Không có cơ chế toggle runtime.

**Cách kiểm tra**
- Xem config đã load bằng `--dry-run`.
- Xem bot có rejoin không (reconnect sẽ join lại với config hiện tại trong memory process).

**Cách khắc phục**
- Sửa config rồi **restart process** để chắc chắn áp dụng.
- Lưu ý: thay đổi file config trên đĩa không tự reload.

### 7.2. Bị server mute/deafen
**Triệu chứng**
- Bot vẫn nghe/nói không như mong đợi dù config đúng.

**Nguyên nhân**
- Moderator/server có thể server-mute/server-deafen bot. Đây là trạng thái phía server, khác self-mute/self-deaf của client.

**Cách kiểm tra**
- Kiểm tra trạng thái bot trong UI Discord (server mute/deafen).

**Cách khắc phục**
- Bỏ server mute/deafen cho bot.
- `is_deaf: true` (self-deaf) là hợp lệ cho use case "giữ chỗ"; nhưng server-side mute/deafen có thể ảnh hưởng hành vi theo cách Discord áp dụng.

### 7.3. Tắt keep-alive
**Triệu chứng**
- Bot vẫn join được nhưng có thể bị Discord coi là idle ở một số trường hợp; hoặc bạn kỳ vọng có audio nhưng không có.

**Nguyên nhân**
- `keep_alive.enabled: false` làm `VoiceKeeper` không tạo/play `SilenceStream`.

**Cách kiểm tra**
- Xem `keep_alive.enabled` trong `--dry-run`.
- Log debug: khi bật có thể thấy `Keep-alive silence playback started`.

**Cách khắc phục**
- Bật `keep_alive.enabled: true` (mặc định).
- Dù bật keep-alive, vẫn có thể có disconnect phía Discord; watchdog + reconnect sẽ xử lý.

## 8. Vấn đề môi trường chạy (systemd/pm2/.env)

### 8.1. `.env` không được load
**Triệu chứng**
- Lỗi thiếu env var dù đã có `.env`.

**Nguyên nhân**
- `.env` nằm sai thư mục so với working directory của process.
- Service chạy từ thư mục khác.

**Cách kiểm tra**
- Xác nhận `WorkingDirectory` (systemd) hoặc `cwd` (pm2).
- Chạy thủ công trong đúng thư mục project.

**Cách khắc phục**
- Đặt `.env` ở root project (cùng cấp chạy app) hoặc đảm bảo cwd đúng.
- Hoặc set biến trong service manager (Environment/EnvironmentFile).

### 8.2. Biến env không như kỳ vọng (ưu tiên)
**Triệu chứng**
- Giá trị token/biến khác với `.env`.

**Nguyên nhân**
- Biến môi trường thực đã được set trước đó và **thắng** `.env`.

**Cách kiểm tra**
- In biến trong shell/service context (cẩn thận không lộ token).

**Cách khắc phục**
- Cập nhật đúng nguồn biến thực sự đang được dùng.
- Khi debug, unset biến cũ hoặc sửa `.env` đúng nhưng nhớ env thực vẫn ưu tiên.

### 8.3. systemd restart liên tục
**Triệu chứng**
- `systemctl status` thấy restart loop.

**Nguyên nhân**
- Exit code 1 do config/ fatal bots.
- `Restart=always` sẽ restart cả khi lỗi cấu hình.

**Cách kiểm tra**
```bash
sudo systemctl status fillroomdisc
sudo journalctl -u fillroomdisc -n 200 --no-pager
```

**Cách khắc phục**
- Chạy `npm run check` trước khi enable/start.
- Sửa root cause; sau đó `systemctl restart fillroomdisc`.

### 8.4. pm2 restart liên tục
**Triệu chứng**
- `pm2 ls` thấy restart count tăng.

**Cách kiểm tra**
```bash
pm2 logs fillroomdisc --lines 200
pm2 describe fillroomdisc
```

**Cách khắc phục**
- Sửa config/token/permissions.
- Kiểm tra `cwd`, `script`, `args` trỏ đúng `dist/index.js` và config.

## 9. Khi cần báo bug

Thu thập thông tin sau (không bao gồm token thật):
- Phiên bản Node (`node -v`), OS, cách chạy (dev/build/systemd/pm2).
- Lệnh đã chạy và exit code.
- File config đã **redact** token (hoặc output `--dry-run`).
- Log JSON liên quan (trước và sau sự cố), gồm `msg`, `reason`, `error`, `bot`, `guildId`, `voiceChannelId`.
- Bước tái hiện tối thiểu.

Xem thêm: [development](./development.md).
