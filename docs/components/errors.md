# Phân loại & làm sạch lỗi (`src/bot/errors.ts`)

## 1. Mục đích

`src/bot/errors.ts` cung cấp các helper nhỏ nhưng quan trọng cho runtime bot:

- phân loại lỗi **fatal (không nên retry)** vs transient cho login/gateway/voice;
- nhận diện close code vĩnh viễn;
- redaction chuỗi có nguy cơ chứa token/secret;
- format lỗi `unknown` thành chuỗi ngắn, an toàn để log.

Module này được dùng ở ranh giới lỗi để tránh hai rủi ro: retry vô ích với lỗi cấu hình xấu, và lộ token vào log.

## 2. Vị trí & phụ thuộc

- **Đường dẫn:** `src/bot/errors.ts`
- **Import nội bộ:** không.
- **Phụ thuộc ngoài:** không.
- **Được dùng bởi:**
  - `src/bot/BotInstance.ts` — phân loại login fatal, fatal close code, log lỗi an toàn.
  - `src/bot/VoiceKeeper.ts` — phát hiện fatal close code và log lỗi an toàn.
  - `src/index.ts` — `describeError()` cho startup/unhandled rejection/uncaught exception.
- **Tài liệu liên quan:** [`./bot-instance.md`](./bot-instance.md), [`./voice-keeper.md`](./voice-keeper.md), [`./runtime.md`](./runtime.md), [`../troubleshooting.md`](../troubleshooting.md).

## 3. API công khai

```ts
export const FATAL_CLOSE_CODES: ReadonlySet<number>;

export function isFatalCloseCode(code: number): boolean;
export function isFatalLoginError(error: unknown): boolean;
export function redactSecrets(text: string): string;
export function describeError(error: unknown): string;
```

| Symbol | Tham số | Trả về | Ghi chú |
| --- | --- | --- | --- |
| `FATAL_CLOSE_CODES` | — | `ReadonlySet<number>` | Tập close code vĩnh viễn cho gateway/voice. |
| `isFatalCloseCode(code)` | `code: number` | `boolean` | `true` khi code nằm trong `FATAL_CLOSE_CODES`. |
| `isFatalLoginError(error)` | `error: unknown` | `boolean` | Duyệt cause chain; nhận diện token/intent/HTTP 401-403/close code fatal login. |
| `redactSecrets(text)` | `text: string` | `string` | Thay chuỗi giống token/secret bằng `[REDACTED]`. |
| `describeError(error)` | `error: unknown` | `string` | Chuỗi mô tả ngắn, không dump object thô, đã redact. Không ném. |

## 4. Hành vi chi tiết

### 4.1. Fatal close codes

`FATAL_CLOSE_CODES` chứa chính xác:

| Code | Ý nghĩa (theo comment/source) | Hệ quả |
| ---: | --- | --- |
| 4003 | Not authenticated | Fatal, không retry vô ích. |
| 4004 | Authentication failed (invalid token) | Fatal. |
| 4010 | Invalid shard | Fatal. |
| 4011 | Sharding required | Fatal. |
| 4012 | Invalid API version | Fatal. |
| 4013 | Invalid intent(s) | Fatal. |
| 4014 | Disallowed intent(s) | Fatal. |

`isFatalCloseCode(code)` chỉ là `FATAL_CLOSE_CODES.has(code)`.

### 4.2. Phân loại fatal login error

`isFatalLoginError()` coi lỗi là fatal khi phát hiện bất kỳ dấu hiệu sau trong error object hoặc trong `cause` chain:

| Nhóm | Dấu hiệu |
| --- | --- |
| Discord.js marker trong `name` | `TokenInvalid`, `TokenMissing`, `DisallowedIntents` (khớp chính xác hoặc chuỗi có chứa marker, ví dụ `Error [TokenInvalid]`). |
| Discord.js marker trong `code` (string) | Như trên. |
| Numeric code | `4004`, `4014`, `401`, `403`. |
| HTTP/status fields | `status`, `statusCode`, `httpStatus`, `closeCode` bằng `401` hoặc `403`. |
| WebSocket close code fields | `code`/`closeCode` bằng `4004` hoặc `4014`. |

Thuật toán:

- Duyệt `current = error`, sau đó đi theo `record.cause`.
- Dùng `Set` để tránh vòng lặp cause chain.
- Chỉ inspect giá trị là object/function.

Các lỗi thường được xem là transient (trả `false`): `ECONNRESET`, `ETIMEDOUT`, HTTP 5xx, 429, close code không fatal như `4000`/`1000`/`4008`, `null`/`undefined`.

### 4.3. Redaction chuỗi

`redactSecrets(text)` áp dụng lần lượt các regex:

1. `\b(?:Bot|Bearer)\s+[A-Za-z0-9._~+/=-]{8,}` (case-insensitive) — che header/token dạng Bearer/Bot.
2. `\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{20,}\b` — che chuỗi dạng Discord bot token (`base64.base64.base64`).
3. `\b[A-Za-z0-9_-]{20,}\b` — che chuỗi opaque dài (>=20 ký tự chữ/số/`_`/`-`).

Tất cả được thay bằng `[REDACTED]`.

Lưu ý vận hành: pattern thứ 3 có chủ đích rộng để an toàn (an toàn hơn bỏ sót). Nó có thể redact cả chuỗi dài không phải token (ví dụ một số ID/token-like string). Đây là trade-off chấp nhận được cho log lỗi.

### 4.4. `describeError()`

`describeError(error)` cố gắng tạo chuỗi ngắn, ổn định, không lộ secret:

- `null` => `"null"`, `undefined` => `"undefined"`.
- string => `redactSecrets(error)`.
- primitive khác => `redactSecrets(String(error))`.
- object/function:
  - đọc `name` (string).
  - đọc code từ `code ?? status ?? statusCode ?? closeCode` (string/number).
  - đọc message từ `message ?? reason` (string).
  - ghép dạng `Name code=...: message` (chỉ phần có mặt).
  - nếu rỗng: fallback `String(error)` hoặc `Object.prototype.toString.call(error)`.
  - nếu có `cause` khác chính nó và `cause` không rỗng/không phải `"unknown error"`: nối ` (cause: <describeError(cause)>)`.
  - cuối cùng chạy `redactSecrets()`.
- Mọi exception nội bộ => `"unknown error"`.

Đảm bảo an toàn:

- Không JSON-stringify object gốc (tránh vô tình lộ field `token`).
- Không liệt kê property tùy ý.
- Luôn redact output.

Ví dụ (minh hoạ):

| Input | Output đại diện |
| --- | --- |
| `{ name: 'Error [TokenInvalid]', message: 'An invalid token was provided.' }` | Có `TokenInvalid` và message, không có token. |
| `new Error(\`login failed for token ${token}\`)` | Chứa `login failed` và `[REDACTED]`, không chứa token. |
| `{ status: 401, message: 'Unauthorized' }` | Chứa `401` và `Unauthorized`. |
| `{ closeCode: 4004 }` | Chứa `4004`. |
| `Error('socket hang up')` | `Error: socket hang up` (đã redact nếu cần). |

## 5. Tương tác

| Caller | Dùng hàm | Hợp đồng |
| --- | --- | --- |
| `BotInstance` | `isFatalLoginError`, `isFatalCloseCode`, `describeError` | Fatal login/close code => dừng retry bot đó; mọi log lỗi phải đi qua `describeError()`. |
| `VoiceKeeper` | `isFatalCloseCode`, `describeError` | Fatal voice close code => mark fatal; log lỗi an toàn. |
| `index.ts` | `describeError` | Dùng cho rejected startup/unhandledRejection/uncaughtException/fatal console path. |

## 6. Trạng thái & lỗi

- Module không có state.
- `describeError()` được thiết kế **không throw** (trả `"unknown error"` khi chính nó gặp lỗi).
- `isFatalLoginError()` / `isFatalCloseCode()` / `redactSecrets()` cũng là hàm thuần.

## 7. Ghi chú vận hành / bảo mật

- Đây là lớp phòng vệ cuối cùng trước khi lỗi đi vào log. Không log `error` object thô nếu có thể chứa token; log `{ error: describeError(error) }`.
- Đừng nới lỏng regex redaction nếu chưa có lý do rất mạnh; false positive (redact nhầm) an toàn hơn false negative (lọt token).
- Fatal classification chỉ dùng cho các lỗi rõ ràng không thể tự khỏi (token sai, intents sai, shard/config Discord sai). Lỗi mạng/5xx/429/close code thường => để cơ chế retry xử lý.

## 8. Kiểm thử & tài liệu liên quan

- **Tests:** `tests/errors.test.ts`
  - `FATAL_CLOSE_CODES` đúng tập giá trị.
  - `isFatalCloseCode()` phân loại fatal/transient.
  - `isFatalLoginError()` nhận diện token/intent marker, HTTP 401/403, close code 4004/4014, cause chain; coi network/5xx/429/null/undefined là transient.
  - `describeError()` gồm name/code/message/status, mô tả Error thường, không lộ token, redact bearer/placeholder secret, xử lý primitives/null/undefined an toàn.
- **Tài liệu liên quan:** [`../troubleshooting.md`](../troubleshooting.md), [`../lifecycle.md`](../lifecycle.md), [`./runtime.md`](./runtime.md), [`./bot-instance.md`](./bot-instance.md), [`./voice-keeper.md`](./voice-keeper.md).
