# Phát triển (Development)

Tài liệu này dành cho người phát triển/contributor của FillRoomDisc. Dự án là ứng dụng Node.js + TypeScript (ESM) chạy một process để giữ nhiều bot Discord ở voice channel 24/7.

Xem thêm: [Kiến trúc](./architecture.md), [Cấu hình](./configuration.md), [Vòng đời runtime](./lifecycle.md), [Xử lý sự cố](./troubleshooting.md), [Triển khai](./deployment.md).

## 1. Yêu cầu môi trường

- Node.js `>= 20` (xem `package.json.engines`).
- npm.
- Không cần native build tool đặc biệt cho `@discordjs/opus` vì project dùng `opusscript`.

Cài dependency:

```bash
npm install
```

## 2. Scripts

Các script trong `package.json`:

| Script | Lệnh | Mục đích |
|---|---|---|
| `npm run dev` | `tsx src/index.ts` | Chạy runtime từ TypeScript source (dev). |
| `npm run build` | `tsc -p tsconfig.build.json` | Build `src/` ra `dist/`. |
| `npm start` | `node dist/index.js` | Chạy bản build production. |
| `npm run check` | `tsx src/cli.ts --check-config --config config/config.yaml` | Validate config local (không kết nối Discord). |
| `npm test` | `vitest run` | Chạy unit tests. |
| `npm run typecheck` | `tsc -p tsconfig.json --noEmit` | Typecheck toàn bộ `src` + `tests`. |

Lưu ý:
- `npm run dev` / `npm start` sẽ thực sự kết nối Discord nếu config hợp lệ. Không dùng khi chỉ muốn kiểm tra config.
- `npm run check` dùng `config/config.yaml` theo script; có thể gọi CLI trực tiếp để chỉ định file khác.

## 3. Cấu trúc project

```text
.
├─ config/
│  └─ config.example.yaml      # mẫu config (copy thành config.yaml)
├─ docs/                       # tài liệu
├─ src/
│  ├─ index.ts                 # runtime entrypoint (supervisor)
│  ├─ cli.ts                   # parse args + check-config/dry-run
│  ├─ config.ts                # load/expand env/validate/merge config
│  ├─ logger.ts                # pino logger + redaction
│  ├─ backoff.ts               # exponential backoff + jitter
│  └─ bot/
│     ├─ BotInstance.ts        # lifecycle 1 bot (login/recreate client)
│     ├─ VoiceKeeper.ts        # join voice, watchdog, reconnect, keep-alive
│     ├─ silence.ts            # SilenceStream Opus frame
│     └─ errors.ts             # phân loại lỗi + redact secrets
├─ tests/                      # vitest unit tests
├─ .env.example
├─ package.json
├─ tsconfig.json               # typecheck (src + tests)
└─ tsconfig.build.json         # build chỉ src -> dist
```

Các file local (gitignored): `config/config.yaml`, `.env`.

## 4. Quy ước TypeScript / ESM

- Project dùng ESM (`"type": "module"`).
- Import nội bộ trong source phải dùng hậu tố `.js` (ví dụ `import { loadConfig } from './config.js';`) vì output/runtime là ESM trên NodeNext.
- TypeScript strict (`strict: true`, `noUncheckedIndexedAccess: true`).
- Code style hiện tại: class/module nhỏ, tên rõ nghĩa, tránh abstraction không cần thiết.
- JSDoc được dùng cho public API/class/method/helper quan trọng (đặc biệt ở `config.ts`, `backoff.ts`, runtime classes). Khi thêm API mới hoặc logic không hiển nhiên, thêm JSDoc ngắn gọn.

## 5. Quy tắc bảo mật / secrets

- **Không bao giờ log token thô.** Dùng `maskToken()` cho CLI/output người đọc; logger có `redact` paths cho `token`.
- `describeError()`/`redactSecrets()` phải được dùng khi log lỗi có thể chứa secret.
- Không in token thật trong test, docs ví dụ, issue, hoặc commit.
- Không commit `config/config.yaml` và `.env`.
- Chỉ hỗ trợ bot token Discord; self-bot/user token vi phạm Discord ToS.

## 6. Config validation: cách hoạt động

Validation nằm trong `src/config.ts` (hand-written, không dùng schema library runtime).

Đặc điểm chính:
- Load YAML bằng `yaml`.
- Expand `${ENV_VAR}` trên mọi string trước khi validate (`expandEnv`).
- Thu thập lỗi theo kiểu aggregated (`ConfigIssue[]`) và ném `ConfigError` với message dạng:
  - `Configuration validation failed with N issue(s):`
  - `1. <path>: <message>`
- Strict unknown key (`collectUnknownKeys`) cho top-level/global/bot/reconnect/keep_alive.
- Snowflake ID chỉ nhận string 17-20 chữ số (`/^\d{17,20}$/`); số sẽ bị reject kèm gợi ý quote.
- Token bị reject nếu rỗng/placeholder/duplicate.
- Merge per-bot: `defaults <- global <- bot`; một số field bắt buộc sau merge (`guild_id`, `voice_channel`, `token`).

Lưu ý: validation config là code thủ công trong `src/config.ts` (không dùng thư viện schema/validation bên ngoài).

## 7. Checklist thêm field config mới

Khi thêm field mới, cập nhật đồng bộ (tránh drift):

1. **Schema/typing (`src/config.ts`)**
   - Thêm vào interface/type phù hợp (`ResolvedBotConfig`, `ReconnectConfig`, `KeepAliveConfig`, ...).
   - Thêm default constant nếu cần.
   - Thêm key vào allowlist (`GLOBAL_KEYS`/`BOT_KEYS`/RECONNECT_KEYS/KEEP_ALIVE_KEYS`).
2. **Read/parse**
   - Thêm hàm/nhánh đọc (`readOptionalBoolean/String/Integer/...`) trong `readSettings()` hoặc hàm section tương ứng.
   - Ghi `path` rõ ràng cho issue.
3. **Merge/resolve**
   - Cập nhật merge logic (defaults <- global <- bot).
   - Kiểm tra quan hệ cross-field nếu có (ví dụ min/max).
4. **Runtime usage**
   - Cập nhật `BotInstance`/`VoiceKeeper`/`index.ts`/`cli.ts` nếu field ảnh hưởng hành vi.
   - Đảm bảo không log secret.
5. **Safe output**
   - Cập nhật `toSafeConfig()` và `printSafeConfig()`/CLI summary nếu field cần hiển thị.
6. **Tests (`tests/`)**
   - Thêm test cho default, override, invalid type/value, merge, unknown key (nếu liên quan).
7. **Docs + mẫu config**
   - Cập nhật `config/config.example.yaml`.
   - Cập nhật `docs/configuration.md` (source of truth cho schema) và các doc liên quan.
   - Cập nhật `--dry-run`/`--check-config` kỳ vọng nếu output thay đổi.
8. **Verify**
   - Chạy `npm run typecheck`, `npm test`, `npm run build`, và `npm run check` (với env dummy).

## 8. Tests

Project dùng Vitest (`vitest run`).

Hiện có 4 file test / 38 test:
- `tests/config.test.ts`: load defaults, override/merge, validation issues, env expansion, duplicate/token/name, snowflake quote hint, unknown key, masking.
- `tests/backoff.test.ts`: exponential, cap, jitter bounds, reset, maxAttempts, consumed attempts.
- `tests/errors.test.ts`: fatal close codes, fatal login classification, redaction, describeError.
- `tests/silence.test.ts`: SilenceStream frame/timing/backpressure/stop/invalid args.

Quy ước test:
- Unit tests phải **không gọi mạng/Discord thật**.
- Dùng fake timers cho timing (`vi.useFakeTimers(...)`) như `tests/silence.test.ts`.
- Dùng temp dir/file cho config tests và dọn sạch trong `afterEach`.
- Khi thêm tính năng, thêm test cạnh case lỗi (không chỉ happy path).

Chạy:

```bash
npm test
npm run typecheck
```

## 9. Debug tips

- Config chỉ:
  ```bash
  npx tsx src/cli.ts --check-config --config config/config.yaml
  npx tsx src/cli.ts --dry-run --config config/config.yaml
  ```
- Log chi tiết runtime:
  ```bash
  npx tsx src/index.ts --config config/config.yaml --log-level debug
  ```
- Log là JSON pino: lọc bằng `jq` (Linux) hoặc công cụ tương đương.
- Khi debug lỗi voice/login, chú ý các field: `bot`, `reason`, `error`, `attempt`, `delayMs`, `status`.
- `--check-config/--dry-run` không kết nối Discord; `npm run dev/start` có kết nối.

## 10. Ghi chú dependency

- `discord.js`: Discord gateway/client.
- `@discordjs/voice`: voice connection/audio player.
- `@snazzah/davey`: DAVE/E2E voice encryption support.
- `@noble/ciphers`: provider mã hóa (xchacha20poly1305) cho voice encryption stack.
- `opusscript`: pure-JS Opus fallback (tránh native build của `@discordjs/opus`).
- `pino`: structured JSON logging.
- `yaml`: parse YAML config.
- `dotenv`: auto-load `.env`.

Khi cập nhật dependency voice/encryption, cần smoke test thực tế với Discord voice (ngoài unit tests).

## 11. Build artifacts và tsconfig

- `tsconfig.json`: cấu hình typecheck chung, `include` cả `src/**/*.ts` và `tests/**/*.ts`, `noEmit` khi chạy typecheck.
- `tsconfig.build.json`: extend tsconfig base, build chỉ `src/**/*`, `rootDir: src`, `outDir: dist`.
- Output build nằm ở `dist/`.

Lý do tách: typecheck cần bao phủ tests; build production không được emit tests vào `dist`.

## 12. Báo lỗi (bug report)

Khi báo bug, vui lòng cung cấp:
- Mô tả ngắn + impact.
- Bước tái hiện tối thiểu (commands đã chạy).
- Expected vs actual.
- Node version (`node -v`), OS, commit/version.
- Config đã redact token (ưu tiên output `npx tsx src/cli.ts --dry-run --config ...`).
- Log JSON liên quan (bao gồm `msg`, `reason`, `error`, `bot`, `guildId`, `voiceChannelId`).
- Có dùng systemd/pm2 hay chạy trực tiếp không.

**Không bao giờ gửi token thật** (Discord bot token, `.env` raw). Nếu nghi token lộ, rotate token ngay.

## 13. Checklist trước khi mở PR / commit

- [ ] Đã đọc và giữ thay đổi nhỏ, đúng scope.
- [ ] Không sửa runtime logic ngoài phạm vi yêu cầu.
- [ ] Không thêm secret/token vào code, test, docs, log.
- [ ] Nếu đổi config schema: đã cập nhật code + tests + `config/config.example.yaml` + docs.
- [ ] Nếu đổi behavior/log message: đã cập nhật docs liên quan (đặc biệt troubleshooting/lifecycle).
- [ ] `npm run typecheck` pass.
- [ ] `npm test` pass.
- [ ] `npm run build` pass.
- [ ] `npm run check` pass (hoặc `--check-config` với config mẫu + env dummy).
- [ ] Không chạy `npm start`/`npm run dev` trong môi trường không có ý định kết nối Discord.
