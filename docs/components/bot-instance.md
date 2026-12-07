# Bot instance (`src/bot/BotInstance.ts`)

## 1. Mục đích

`src/bot/BotInstance.ts` sở hữu **một bot** trong tiến trình FillRoomDisc. Mỗi instance quản lý:

- một `discord.js.Client` riêng, được tạo lại khi cần;
- đăng nhập gateway bằng token của bot, có retry/backoff cho lỗi tạm thời;
- một `VoiceKeeper` được tạo sau khi gateway ready, và được “ensure” lại khi gateway resume hoặc khi bot bị kéo khỏi voice channel;
- vòng đời start/stop và trạng thái tổng hợp (`getStatus()`) để runtime giám sát.

Điểm quan trọng: lỗi fatal của một bot **chỉ** đánh dấu bot đó fatal. Các bot khác trong cùng process vẫn tiếp tục, trừ khi tất cả bot fatal ngay sau startup (do `src/index.ts` quyết định).

## 2. Vị trí & phụ thuộc

- **Đường dẫn:** `src/bot/BotInstance.ts`
- **Import nội bộ:**
  - `../backoff.js` — `Backoff` cho login/recreate client.
  - `../config.js` — type `ResolvedBotConfig`.
  - `../logger.js` — type `Logger`.
  - `./errors.js` — `describeError`, `isFatalCloseCode`, `isFatalLoginError`.
  - `./VoiceKeeper.js` — `VoiceKeeper`.
- **Phụ thuộc ngoài:**
  - `discord.js` — `Client`, `Events`, `GatewayIntentBits`; type `VoiceState`.
- **Được dùng bởi:** `src/index.ts` — tạo instance cho từng bot, gọi `start()`, `getStatus()`, `stop()`.
- **Không được dùng bởi:** `src/cli.ts` (CLI-only mode không chạm Discord), `src/config.ts`, `src/logger.ts`.
- **Tài liệu liên quan:** [`./voice-keeper.md`](./voice-keeper.md), [`./backoff.md`](./backoff.md), [`./errors.md`](./errors.md), [`./runtime.md`](./runtime.md), [`../lifecycle.md`](../lifecycle.md), [`../architecture.md`](../architecture.md).

## 3. API công khai

```ts
export type BotStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'fatal'
  | 'stopped';

export interface BotInstanceOptions {
  /** Per-bot logger (already bound to bot name/guild/channel fields). */
  logger: Logger;
}

export class BotInstance {
  /** Fully resolved configuration for this bot. */
  readonly config: ResolvedBotConfig;

  constructor(config: ResolvedBotConfig, options: BotInstanceOptions);

  /** Starts the bot; resolves on ready/fatal/timeout; never rejects. */
  async start(): Promise<void>;

  /** Stops voice + client and clears timers; idempotent. */
  async stop(): Promise<void>;

  /** Returns the refined overall status. */
  getStatus(): BotStatus;
}
```

| Symbol | Tham số | Trả về / Throws | Ghi chú |
| --- | --- | --- | --- |
| `BotStatus` | — | union 6 trạng thái | Bao gồm `stopped`; `getStatus()` có thể trả khác `status` nội bộ vì phản chiếu voice state. |
| `BotInstanceOptions` | `logger: Logger` | — | Logger nên là child logger đã có `bot`, `guildId`, `voiceChannelId`. |
| `new BotInstance(config, options)` | `config`: `ResolvedBotConfig`; `options.logger` | instance | Khởi tạo `Backoff` login từ `config.reconnect`. Không kết nối Discord cho đến khi `start()`. |
| `config` | — | `ResolvedBotConfig` | Readonly; runtime/index có thể đọc nếu cần. |
| `start()` | — | `Promise<void>` | Idempotent theo nghĩa gọi lại trả cùng `startPromise`. Resolve khi ready + voice start xong, fatal/stopped, hoặc sau timeout ~30s. **Không reject** trong thiết kế. |
| `stop()` | — | `Promise<void>` | Idempotent. Set `stopped`, status `stopped`, cancel sleep, đánh thức invalidation, settle start, teardown runtime. |
| `getStatus()` | — | `BotStatus` | Kết hợp trạng thái nội bộ + gateway client ready + `VoiceKeeper.status`. |

Hằng số nội bộ:

- `START_SETTLE_TIMEOUT_MS = 30_000` — thời gian tối đa `start()` chờ kết quả đầu tiên.

Các field/method private (không phải API công khai): `loginBackoff`, `client`, `readyClient`, `voiceKeeper`, `voiceStart`, `status`, `stopped`, `supervising`, `startPromise`, `startSettled`, `resolveStart`, `startTimer`, `runtimeTeardown`, `invalidationSignalled`, `invalidationResolve`, `sleepTimer`, `sleepResolve`, `clientCleanups`, `isFatal()`, `runSupervisor()`, `buildClient()`, `attachClientListeners()`, `handleClientReady()`, `stopVoiceKeeper()`, `teardownRuntime()`, `destroyClient()`, `runClientCleanups()`, `markFatal()`, `settleStart()`, `signalInvalidation()`, `waitForInvalidation()`, `sleep()`, `cancelSleep()`.

## 4. Hành vi chi tiết

### 4.1. Trạng thái

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> connecting: start()
    connecting --> connected: login ok + gateway ready + voice start
    connecting --> reconnecting: login lỗi tạm thời / chờ backoff
    reconnecting --> connecting: tạo client mới và login lại
    connected --> reconnecting: gateway invalidated hoặc voice chưa connected
    reconnecting --> connected: ready lại
    connecting --> fatal: login fatal / retries exhausted / voice fatal
    reconnecting --> fatal: retries exhausted / voice fatal
    connected --> fatal: voice fatal / fatal close code / channel deleted
    idle --> stopped: stop()
    connecting --> stopped: stop()
    reconnecting --> stopped: stop()
    connected --> stopped: stop()
    fatal --> [*]
    stopped --> [*]
```

Có hai lớp trạng thái cần phân biệt:

- **`status` nội bộ** (`BotStatus`) được cập nhật bởi supervisor và các handler.
- **`getStatus()`** là trạng thái tổng hợp, có thể “nâng cấp” thành `reconnecting` khi gateway chưa ready hoặc voice chưa connected, và thành `fatal` khi `VoiceKeeper` fatal.

`VoiceKeeperStatus` không có `stopped`; khi `BotInstance.stop()` gọi `VoiceKeeper.stop()`, keeper trở về `idle`, còn bot là `stopped`.

### 4.2. `start()` và settle semantics (~30s)

`start()`:

1. Nếu `stopped` → return.
2. Nếu `startPromise` đã tồn tại → return chính promise đó (không start supervisor lần hai).
3. Nếu status đang `idle` → đặt `connecting`.
4. Tạo `startPromise` và lưu `resolveStart`.
5. Đặt `startTimer` 30s. Khi hết hạn:
   - log warn `Initial start did not settle in time; continuing retries in the background` với `{ timeoutMs: 30000, status: getStatus() }`;
   - `settleStart()`.
6. `void this.runSupervisor()`.
7. Return `startPromise`.

`start()` resolve khi một trong các điều kiện:

- gateway ready và voice start lần đầu hoàn tất (thành công hoặc đã schedule retry);
- bot fatal hoặc stopped;
- timeout 30s.

Điểm quan trọng cho vận hành: **login retry tạm thời không giữ `start()` mãi**. Nếu bot chưa ready sau 30s, `start()` vẫn resolve để runtime không bị treo; supervisor tiếp tục retry trong nền. Vì vậy log `Bot start summary`/`Startup complete` có thể xuất hiện khi một bot vẫn đang `reconnecting`.

### 4.3. Supervisor loop

`runSupervisor()` chỉ chạy một lần tại một thời điểm (`supervising` guard). Mỗi vòng lặp:

1. Nếu `stopped` hoặc status `fatal` → thoát loop.
2. Reset `invalidationSignalled = false`.
3. `buildClient()` tạo `discord.js.Client` mới, gắn toàn bộ listener, gán `this.client`, đặt `readyClient = null`.
4. `await client.login(config.token)`:
   - **Lỗi fatal login** (`isFatalLoginError(error)`):
     - destroy client vừa tạo;
     - `markFatal('login-fatal', \`Fatal login error; not retrying this bot: ${describeError(error)}\`)`;
     - return (không retry).
   - **Lỗi tạm thời**:
     - destroy client;
     - nếu stopped/fatal → return;
     - `loginBackoff.next()`;
     - nếu `null` → `markFatal('login-retries', \`Login retry attempts exhausted after ${attempt} attempt(s).\`)` và return;
     - log warn `Login failed; retrying with backoff` với `{ attempt, delayMs, error: describeError(error) }`;
     - `await sleep(delayMs)` rồi `continue`.
5. Sau login thành công:
   - nếu stopped/fatal → destroy client và return;
   - nếu `this.client !== client` → `continue` (client đã bị thay bởi một vòng khác);
   - `loginBackoff.reset()`;
   - `handleClientReady(client)` (tạo/ensure `VoiceKeeper`);
   - log info `Discord login successful; bot is online`.
6. `await waitForInvalidation()` — chờ một trong các tín hiệu: session invalidated, stop, fatal.
7. Sau khi thức:
   - nếu stopped/fatal → destroy client và return;
   - log warn `Gateway session invalidated; recreating client`;
   - `await stopVoiceKeeper()`;
   - `await destroyClient(client)`;
   - `loginBackoff.next()`; nếu `null` → `markFatal('session-invalidated-retries', \`Client recreate attempts exhausted after ${attempt} attempt(s).\`)` và return;
   - log warn `Recreating Discord client with backoff` với `{ attempt, delayMs }`;
   - `await sleep(delayMs)` rồi lặp lại.

Nếu toàn bộ supervisor throw bất ngờ, catch ngoài cùng log error `Bot supervisor failed unexpectedly` và `markFatal('supervisor', \`Bot supervisor encountered an unexpected error: ${describeError(error)}\`)`.

`loginBackoff` được dùng chung cho cả login failure và session recreate. Nó được reset sau login thành công (trong supervisor và trong handler `ClientReady`), nên mỗi sự cố mới bắt đầu lại từ attempt 1.

### 4.4. Client tối giản và gateway listeners

`buildClient()` tạo:

```ts
new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});
```

Đây là các **non-privileged intents**; không cần `MessageContent`, `GuildMembers`, hay các privileged intent khác. Client chỉ cần đọc guild/channel/voice state để join voice.

`attachClientListeners(client)` gắn các handler sau (tất cả đều bỏ qua nếu `this.client !== client` hoặc đã stopped):

| Event | Hành vi | Log / hệ quả |
| --- | --- | --- |
| `ClientReady` | Log, `loginBackoff.reset()`, `handleClientReady(client)` | `Discord client ready`; có thể trùng với login-success path nhưng `readyClient` guard đảm bảo xử lý một lần/client. |
| `Error` | Log error và tiếp tục | `Discord client error (continuing)` |
| `ShardError` | Log warn; discord.js tự xử lý reconnect | `Gateway shard error (discord.js will handle reconnection)` |
| `ShardDisconnect` | Nếu close code fatal → `markFatal('shard-disconnect-fatal', ...)`; ngược lại log warn và chờ discord.js reconnect | `Gateway shard <id> disconnected with fatal close code <code>; this bot will not retry.` hoặc `Gateway shard disconnected; waiting for discord.js to reconnect` |
| `ShardReady` | Log và `ensureConnected('gateway-resume')` nếu có keeper | `Gateway shard resumed; ensuring voice connection` |
| `ShardResume` | Như `ShardReady` | Như trên |
| `Invalidated` | Log warn và `signalInvalidation()` để supervisor recreate client | `Gateway session invalidated; client will be recreated` |
| `VoiceStateUpdate` | Chỉ xử lý state của chính bot; nếu bot rời/đổi khỏi target channel → `ensureConnected('voice-state-changed')` | `Bot is no longer in the target voice channel; rejoining` |
| `ChannelDelete` | Nếu channel bị xóa là target → `markFatal('channel-deleted', ...)` | `Target voice channel <id> was deleted; this bot cannot continue. Update voice_channel and restart.` |
| `GuildUnavailable` | Nếu guild là target → log warn; retry vẫn tiếp tục | `Target guild is unavailable; retries will continue` |

Listener cleanup được lưu trong `WeakMap<Client, Array<() => void>>` và chạy khi destroy client. Lỗi remove listener bị nuốt để shutdown không throw.

Chi tiết `ShardDisconnect`:

- `isFatalCloseCode(closeEvent.code)` dùng `FATAL_CLOSE_CODES` (`4003`, `4004`, `4010`, `4011`, `4012`, `4013`, `4014`).
- Fatal → bot fatal, không retry.
- Không fatal → chỉ log warn; discord.js tự reconnect shard.

Chi tiết `VoiceStateUpdate`:

- Bỏ qua nếu không phải state của bot (`newState.id !== client.user?.id`).
- Bỏ qua nếu bot đang ở đúng `config.voiceChannelId`.
- Nếu bot rời channel, bị move sang channel khác, hoặc `channelId` thành `null` → log warn và gọi `VoiceKeeper.ensureConnected('voice-state-changed')`.
- Lỗi ensure được catch và log warn `Voice rejoin after voice-state change failed`.

### 4.5. `handleClientReady()` và wiring với VoiceKeeper

`handleClientReady(client)`:

1. Guard: phải là client hiện tại, chưa stopped/fatal; nếu `readyClient === client` → return (đã xử lý).
2. Đặt `readyClient = client`, `status = 'connected'`.
3. Log info `Discord gateway connected` với `{ userId: client.user?.id }`.
4. Nếu chưa có `voiceKeeper`:
   - tạo `new VoiceKeeper(client, this.config, this.logger)`;
   - gán `keeper.onFatal = (reason) => this.markFatal('voice-fatal', \`Voice keeper can no longer retry (${reason}).\`)`;
   - lưu keeper;
   - gọi `keeper.start()`; lưu promise vào `voiceStart`; catch lỗi log warn `Initial voice start failed`; `finally` gọi `settleStart()`.
5. Nếu đã có keeper (ví dụ sau shard resume):
   - gọi `ensureConnected('gateway-ready')`; catch lỗi log warn `Voice ensure after ready failed`.

`stopVoiceKeeper()`:

- Lấy keeper hiện tại; đặt `voiceKeeper = null`, `voiceStart = null`, `readyClient = null`.
- Nếu không có keeper → return.
- `await keeper.stop()`; lỗi log debug `Error stopping voice keeper`.

`VoiceKeeper.onFatal` là **additive hook** do `BotInstance` gán; nhờ đó keeper có thể báo ngược trạng thái terminal mà không cần biết về `BotInstance`.

### 4.6. `stop()`, teardown và tính idempotent

`stop()`:

1. Nếu đã stopped → return.
2. Đặt `stopped = true`, `status = 'stopped'`.
3. `cancelSleep()` — huỷ backoff sleep đang chờ và resolve promise để supervisor không bị treo.
4. `signalInvalidation()` — đánh thức `waitForInvalidation()`.
5. `settleStart()` — nếu `start()` còn chờ thì resolve.
6. `await teardownRuntime()`.
7. Log info `Bot stopped`.

`teardownRuntime()`:

- Nếu `runtimeTeardown` đã tồn tại → trả promise đó (dedupe cho stop/fatal đồng thời).
- Tạo teardown: `await stopVoiceKeeper()`, sau đó lấy `this.client` và `await destroyClient(client)`.
- Lưu promise, `await`, và clear nếu vẫn là promise hiện tại.

`destroyClient(client)`:

- Chạy và clear listener cleanup của client.
- Nếu `this.client === client` → `this.client = null`; nếu `readyClient === client` → `readyClient = null`.
- `await client.destroy()`; lỗi log debug `Error while destroying Discord client`.

`markFatal(reason, message)`:

1. Idempotent: nếu stopped/fatal → return.
2. Đặt `status = 'fatal'`.
3. `cancelSleep()`, `signalInvalidation()`, `settleStart()`.
4. Log error với `{ reason }` và message.
5. `void teardownRuntime()` (không await; dọn dẹp chạy nền).

Nhờ các guard và teardown dedupe, gọi `stop()`/`markFatal()` nhiều lần hoặc đồng thời không tạo double destroy hay lỗi.

### 4.7. Ngủ, huỷ và invalidation

- `sleep(ms)` tạo một timer và lưu resolver; hết hạn thì clear timer và resolve.
- `cancelSleep()` clear timer (nếu có), clear resolver và resolve promise ngay. Được gọi bởi `stop()` và `markFatal()`.
- `signalInvalidation()` đặt `invalidationSignalled = true` và resolve waiter hiện tại (nếu có).
- `waitForInvalidation()`:
  - nếu cờ đã được set → reset cờ và resolve ngay;
  - ngược lại tạo promise và lưu resolver.
- `settleStart()` chỉ resolve `startPromise` một lần (`startSettled` guard), clear `startTimer`, và gọi resolver.

### 4.8. `getStatus()` — trạng thái tổng hợp

Thứ tự quyết định:

1. `stopped` → `stopped`.
2. `status` nội bộ là `fatal` → `fatal`.
3. `voiceKeeper?.status === 'fatal'` → `fatal` (kể cả khi gateway client vẫn còn connected).
4. `clientReady = client !== null && readyClient === client && client.isReady()`.
5. Nếu `clientReady`:
   - `voiceKeeper?.status === 'connected'` → `connected`;
   - ngược lại → `reconnecting` (gateway sống nhưng voice chưa sẵn sàng).
6. Nếu status nội bộ là `connected` nhưng gateway không còn ready → `reconnecting`.
7. Ngược lại trả status nội bộ (`idle`, `connecting`, `reconnecting`).

Điều này cho phép runtime phân biệt “gateway còn sống nhưng voice đang reconnect” với “bot đã chết hẳn”. `src/index.ts` dùng `getStatus()` để đếm `aliveCount`/`fatalCount`.

### 4.9. Login fatal vs transient

`isFatalLoginError(error)` (xem [`./errors.md`](./errors.md)) coi là fatal khi gặp:

- marker `TokenInvalid`, `TokenMissing`, `DisallowedIntents` trong `name` hoặc `code` (kể cả dạng `Error [TokenInvalid]`);
- HTTP `401`/`403` qua `code`, `status`, `statusCode`, `httpStatus`;
- close code `4004`/`4014` qua `code`/`closeCode`;
- bất kỳ dấu hiệu trên trong cause chain.

Fatal login → `markFatal('login-fatal', ...)`, không retry. Các lỗi mạng/5xx/429/close code không fatal → transient, dùng backoff. Khi `maxAttempts > 0` và `next()` trả `null`, bot fatal với `login-retries` hoặc `session-invalidated-retries`.

## 5. Tương tác

| Bên gọi / bị gọi | Cách dùng | Hợp đồng |
| --- | --- | --- |
| `src/index.ts` → `BotInstance` | `new BotInstance(config, { logger })` với child logger | Mỗi bot một instance; logger đã bind `bot`/`guildId`/`voiceChannelId`. |
| `src/index.ts` → `BotInstance` | `start()` trong `Promise.allSettled` | `start()` không reject; một bot lỗi không chặn bot khác. |
| `src/index.ts` → `BotInstance` | `getStatus()` để đếm alive/fatal | Trạng thái tổng hợp phản chiếu cả voice fatal. |
| `src/index.ts` → `BotInstance` | `stop()` khi shutdown | Idempotent; teardown voice + client. |
| `BotInstance` → `VoiceKeeper` | Tạo khi gateway ready; `start()`, `ensureConnected()`, `stop()`, đọc `status`, gán `onFatal` | Xem [`./voice-keeper.md`](./voice-keeper.md). |
| `BotInstance` → `Backoff` | Tạo `loginBackoff` từ `config.reconnect`; `next()`, `reset()` | `maxAttempts = 0` là vô hạn; hết lượt → fatal. |
| `BotInstance` → `errors` | `isFatalLoginError`, `isFatalCloseCode`, `describeError` | Phân loại fatal/transient và log an toàn, không lộ token. |
| `BotInstance` → `discord.js` | `Client`, `Events`, `GatewayIntentBits`, `client.login/destroy`, `client.isReady` | Chỉ dùng gateway + voice state; không gửi message. |
| `BotInstance` → `Logger` | Log info/warn/debug/error | Logger con per bot; không log token. |

`BotInstance` không đọc trực tiếp file config, không tự tạo logger, không tự quyết định exit code process. Các quyết định process-level thuộc `src/index.ts`.

## 6. Trạng thái & lỗi

### 6.1. Fatal do BotInstance

| Reason | Khi nào | Message/log |
| --- | --- | --- |
| `login-fatal` | `isFatalLoginError()` trả `true` | `Fatal login error; not retrying this bot: <describeError>` |
| `login-retries` | Login transient nhưng `loginBackoff.next()` trả `null` | `Login retry attempts exhausted after <n> attempt(s).` |
| `session-invalidated-retries` | Session invalidated và `loginBackoff.next()` trả `null` | `Client recreate attempts exhausted after <n> attempt(s).` |
| `supervisor` | Supervisor throw bất ngờ | `Bot supervisor encountered an unexpected error: <describeError>` |
| `shard-disconnect-fatal` | Gateway shard disconnect với close code fatal | `Gateway shard <id> disconnected with fatal close code <code>; this bot will not retry.` |
| `channel-deleted` | Target voice channel bị xóa | `Target voice channel <id> was deleted; this bot cannot continue. Update voice_channel and restart.` |
| `voice-fatal` | `VoiceKeeper.onFatal(reason)` được gọi | `Voice keeper can no longer retry (<reason>).` |

Fatal close codes: `4003`, `4004`, `4010`, `4011`, `4012`, `4013`, `4014` (từ `FATAL_CLOSE_CODES`).

### 6.2. Retryable / không fatal

| Tình huống | Hành vi |
| --- | --- |
| Login lỗi mạng/5xx/429/close code không fatal | Destroy client, chờ backoff, tạo client mới và login lại. |
| Gateway shard error | Log warn; discord.js tự xử lý reconnect. |
| Gateway shard disconnect không fatal | Log warn; chờ discord.js reconnect; không tự tạo client. |
| Session invalidated | Signal supervisor; stop keeper, destroy client, tạo client mới với backoff. |
| Bot bị move/rời khỏi target voice channel | `VoiceKeeper.ensureConnected('voice-state-changed')`; keeper tự retry. |
| Gateway shard ready/resume | `VoiceKeeper.ensureConnected('gateway-resume')`. |
| Guild unavailable | Log warn; retry vẫn tiếp tục. |
| VoiceKeeper retryable (permission, channel fetch tạm thời, voice disconnect...) | Keeper tự retry; BotInstance không fatal. |

### 6.3. Log messages chính

- `Initial start did not settle in time; continuing retries in the background`
- `Bot stopped`
- `Fatal login error; not retrying this bot: <...>`
- `Login retry attempts exhausted after <n> attempt(s).`
- `Login failed; retrying with backoff`
- `Discord login successful; bot is online`
- `Gateway session invalidated; recreating client`
- `Client recreate attempts exhausted after <n> attempt(s).`
- `Recreating Discord client with backoff`
- `Bot supervisor failed unexpectedly`
- `Discord client ready`
- `Discord client error (continuing)`
- `Gateway shard error (discord.js will handle reconnection)`
- `Gateway shard <id> disconnected with fatal close code <code>; this bot will not retry.`
- `Gateway shard disconnected; waiting for discord.js to reconnect`
- `Gateway shard resumed; ensuring voice connection`
- `Voice re-ensure after gateway resume failed`
- `Gateway session invalidated; client will be recreated`
- `Bot is no longer in the target voice channel; rejoining`
- `Voice rejoin after voice-state change failed`
- `Target voice channel <id> was deleted; this bot cannot continue. Update voice_channel and restart.`
- `Target guild is unavailable; retries will continue`
- `Discord gateway connected`
- `Initial voice start failed`
- `Voice ensure after ready failed`
- `Error stopping voice keeper`
- `Error while destroying Discord client`
- `Voice keeper can no longer retry (<reason>).`

### 6.4. Dọn dẹp

- `stop()` và `markFatal()` đều huỷ sleep, đánh thức invalidation, settle start, rồi teardown runtime.
- `teardownRuntime()` dedupe để stop và fatal đồng thời không destroy client hai lần.
- Listener cleanup chạy trước `client.destroy()`; lỗi cleanup bị nuốt.
- `VoiceKeeper` được stop và set `null`; lần ready tiếp theo (nếu có client mới) sẽ tạo keeper mới.

### 6.5. Ghi chú về all-fatal

`src/index.ts` kiểm tra all-fatal **ngay sau startup** (sau `Promise.allSettled(start())`) và exit 1 nếu tất cả bot fatal. `BotInstance` không tự quyết định process exit; nếu tất cả bot trở thành fatal muộn hơn (sau startup), không có kiểm tra all-fatal định kỳ trong `src/index.ts`. Đây là hành vi hiện tại của source; operator nên dựa vào process supervisor/log alerting cho trường hợp muộn.

## 7. Ghi chú vận hành / bảo mật

- **Intents tối thiểu:** chỉ `Guilds` + `GuildVoiceStates`, đều non-privileged; không cần bật privileged intent trong Developer Portal.
- **Token:** chỉ được truyền vào `client.login(config.token)`. Không log token; mọi lỗi login đi qua `describeError()` để redact chuỗi giống token. Không có chỗ nào trong `BotInstance` in config hoặc token.
- **Cô lập fatal theo bot:** token sai, thiếu quyền, channel sai hoặc close code fatal chỉ làm bot đó fatal. Các bot khác vẫn chạy.
- **All-fatal gate chỉ ở startup:** xem mục 6.5; process-level exit 1 khi tất cả bot fatal ngay sau startup. Fatal muộn không tự động exit process.
- **Recreate client:** khi gateway session invalidated, `BotInstance` chủ động destroy client cũ và tạo client mới; voice keeper cũng được stop và tạo lại khi ready.
- **discord.js tự reconnect shard:** với shard disconnect không fatal, `BotInstance` không tạo client mới; nó chờ discord.js xử lý và chỉ ensure voice khi shard ready/resume.
- **Voice do VoiceKeeper quản lý:** permission, channel type `GuildVoice`, user limit, join/reconnect, keep-alive silence, watchdog. `BotInstance` chỉ gọi `ensureConnected` khi cần.
- **Không có runtime mute/deaf toggle:** `isMuted`/`isDeaf` được áp dụng lúc join voice; thay đổi cần restart (xem [`./voice-keeper.md`](./voice-keeper.md)).
- **`max_attempts: 0`:** retry vô hạn cho cả login và recreate; `stable_reset_ms` áp dụng cho voice backoff (trong `VoiceKeeper`).
- **Không có HTTP/health server:** trạng thái quan sát qua log pino và process supervisor.
- **Thay đổi config cần restart:** không có hot reload; đổi token/guild/channel/reconnect phải restart process.
- **Provider packages voice:** `@snazzah/davey`, `@noble/ciphers`, `opusscript` có trong dependency cho voice stack; `BotInstance` không import trực tiếp.

## 8. Kiểm thử & tài liệu liên quan

- **Tests trực tiếp:** hiện không có `tests/bot-instance.test.ts` hay test riêng cho `BotInstance` trong repo. Các module được dùng bởi nó được test riêng:
  - `tests/backoff.test.ts` — delay/jitter/attempts cho login backoff.
  - `tests/errors.test.ts` — `isFatalLoginError`, `isFatalCloseCode`, `describeError`/redaction.
  - `tests/config.test.ts` — `ResolvedBotConfig` defaults/merge mà instance nhận.
  - `tests/silence.test.ts` — keep-alive stream do `VoiceKeeper` dùng.
- **Kiểm thử thủ công an toàn:** `npm run check` hoặc `tsx src/cli.ts --check-config --config config/config.yaml`; `--dry-run` để xem config redacted. Không chạy `npm start`/`npm run dev` và không kết nối Discord trong môi trường không có bot thật.
- **Tài liệu liên quan:** [`../configuration.md`](../configuration.md), [`../lifecycle.md`](../lifecycle.md), [`../architecture.md`](../architecture.md), [`../troubleshooting.md`](../troubleshooting.md), [`../README.md`](../README.md), [`./voice-keeper.md`](./voice-keeper.md), [`./backoff.md`](./backoff.md), [`./errors.md`](./errors.md), [`./runtime.md`](./runtime.md), [`./logger.md`](./logger.md), [`./config.md`](./config.md).
