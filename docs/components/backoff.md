# Backoff (`src/backoff.ts`)

## 1. Mục đích

`src/backoff.ts` cung cấp bộ tính exponential backoff có jitter cho các vòng retry của FillRoomDisc (login/reconnect voice). Nó chỉ tính delay; việc `setTimeout`/sleep/loop do caller thực hiện.

Mục tiêu: tránh retry dồn dập (thundering herd), giới hạn delay bằng `maxDelayMs`, và cho phép dừng retry khi vượt `maxAttempts`.

## 2. Vị trí & phụ thuộc

- **Đường dẫn:** `src/backoff.ts`
- **Import nội bộ:** không.
- **Phụ thuộc ngoài:** không (chỉ dùng `Math`, timer không nằm ở đây).
- **Được dùng bởi:**
  - `src/bot/VoiceKeeper.ts` — backoff reconnect voice.
  - `src/bot/BotInstance.ts` — backoff login/recreate client.
- **Tài liệu liên quan:** [`../lifecycle.md`](../lifecycle.md), [`./config.md`](./config.md), [`./voice-keeper.md`](./voice-keeper.md), [`./bot-instance.md`](./bot-instance.md).

## 3. API công khai

```ts
export interface BackoffOptions {
  /** Base delay in milliseconds for the first attempt. */
  baseDelayMs: number;
  /** Maximum delay cap in milliseconds. */
  maxDelayMs: number;
  /** Maximum number of attempts; 0 means unlimited. */
  maxAttempts: number;
  /** Additive jitter ratio (e.g. 0.2 means +/-20% of raw delay). Defaults to 0.2. */
  jitterRatio?: number;
  /** Random function returning a number in [0, 1). Injectable for tests. Defaults to Math.random. */
  random?: () => number;
}

export interface BackoffStep {
  /** Delay to wait before the next attempt, in integer milliseconds. */
  delayMs: number;
  /** 1-based attempt number for this step. */
  attempt: number;
}

export class Backoff {
  constructor(options: BackoffOptions);
  get attempt(): number;
  next(): BackoffStep | null;
  reset(): void;
}
```

| Symbol | Tham số | Trả về / Throws | Ghi chú |
| --- | --- | --- | --- |
| `new Backoff(options)` | `BackoffOptions` | instance; throw `Error` nếu option không hợp lệ | Validate integer/range ngay ở constructor. |
| `attempt` (getter) | — | `number` | Số lần `next()` đã tiêu thụ thành công cho tới hiện tại; `reset()` đưa về `0`. |
| `next()` | — | `BackoffStep` hoặc `null` | `null` khi đã đạt `maxAttempts` (chỉ khi `maxAttempts > 0`). |
| `reset()` | — | `void` | Đặt lại state để lần `next()` tiếp theo là attempt 1. |

## 4. Hành vi chi tiết

### 4.1. Công thức

Với attempt thứ `n` (1-based, `n = consumedAttempts + 1`):

1. `exponent = n - 1`
2. `raw = min(maxDelayMs, baseDelayMs * 2^exponent)`
3. Lấy `randomValue = random()`; nếu không finite thì dùng `0.5`; clamp về `[0, 1]`.
4. `offset = raw * jitterRatio * (randomValue * 2 - 1)` (additive jitter, biên độ `+/- jitterRatio * raw`)
5. `jittered = raw + offset`
6. `delayMs = max(0, min(maxDelayMs, Math.round(jittered)))`

Kết quả trả về: `{ delayMs, attempt: n }`.

### 4.2. Quy tắc attempt / giới hạn

- `next()` tăng counter nội bộ (`consumedAttempts`) **chỉ khi** thực sự trả về một step (không phải `null`).
- Attempt trong step là **1-based**.
- `maxAttempts = 0` => **vô hạn** (luôn trả step cho đến khi bị `reset()`/bị bỏ).
- `maxAttempts > 0` => tối đa `maxAttempts` lần; sau đó `next()` trả `null` và không tăng counter.
- `reset()` đặt `consumedAttempts = 0`.

### 4.3. Validation constructor

| Option | Ràng buộc | Lỗi |
| --- | --- | --- |
| `baseDelayMs` | integer `> 0` | `Error("baseDelayMs must be an integer > 0, got ...")` |
| `maxDelayMs` | integer `>= baseDelayMs` | `Error("maxDelayMs must be an integer >= baseDelayMs (<base>), got ...")` |
| `maxAttempts` | integer `>= 0` | `Error("maxAttempts must be an integer >= 0, got ...")` |
| `jitterRatio` | finite number trong `[0, 1]`, default `0.2` | `Error("jitterRatio must be a finite number between 0 and 1, got ...")` |
| `random` | function, default `Math.random` | `Error("random must be a function")` |

### 4.4. Bảng delay cho default config

Default reconnect từ config: `baseDelayMs=1000`, `maxDelayMs=60000`, `maxAttempts=0`. Jitter mặc định của `Backoff` là `0.2` (config không cấu hình jitter).

| Attempt | Raw (không jitter) | Min delay (`random=0`) | Mid (`random=0.5`) | Max (`random=1`) |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 1000 | 800 | 1000 | 1200 |
| 2 | 2000 | 1600 | 2000 | 2400 |
| 3 | 4000 | 3200 | 4000 | 4800 |
| 4 | 8000 | 6400 | 8000 | 9600 |
| 5 | 16000 | 12800 | 16000 | 19200 |
| 6 | 32000 | 25600 | 32000 | 38400 |
| 7 | 60000 (cap) | 48000 | 60000 | 60000 (cap) |
| >=8 | 60000 (cap) | 48000 | 60000 | 60000 (cap) |

Ghi chú: giá trị thực tế được `Math.round()` rồi clamp về `[0, maxDelayMs]`.

## 5. Tương tác

| Caller | Cách dùng | Hợp đồng |
| --- | --- | --- |
| `VoiceKeeper` | Tạo `Backoff` từ `config.reconnect.*`; gọi `next()` khi schedule retry; gọi `reset()` sau khi connection ổn định đủ `stableResetMs` | `next() === null` => voice keeper chuyển fatal “retries-exhausted”. |
| `BotInstance` | Tạo `Backoff` từ `config.reconnect.*`; dùng cho login/recreate session | `next() === null` => bot đánh dấu fatal (login/session retries exhausted). |
| `config` | Cung cấp giá trị đã validate | Backoff vẫn tự validate để an toàn khi dùng độc lập. |

Backoff không biết Discord, không biết config schema, không tự sleep.

## 6. Trạng thái & lỗi

- State nội bộ duy nhất: `consumedAttempts`.
- Trạng thái kết thúc retry: `next()` trả `null`.
- Lỗi: chỉ `Error` đồng bộ từ constructor khi option sai.

Không có log, không có timer, không có side effect I/O.

## 7. Ghi chú vận hành / bảo mật

- `max_attempts: 0` trong config nghĩa là retry vô hạn; đây là lựa chọn mặc định.
- `stableResetMs` không nằm trong `Backoff` — nó được `VoiceKeeper` dùng để quyết định khi nào gọi `reset()`.
- Jitter mặc định 20% giúp giảm reconnect storm khi nhiều bot cùng rớt.
- Delay được làm tròn integer milliseconds, phù hợp cho `setTimeout`.
- Không có thông tin nhạy cảm.

## 8. Kiểm thử & tài liệu liên quan

- **Tests:** `tests/backoff.test.ts`
  - delay tăng theo exponential khi `jitterRatio=0`.
  - cap ở `maxDelayMs`.
  - jitter additive nằm trong biên và bị clamp ở `maxDelayMs`.
  - `reset()` đưa về attempt 1.
  - tôn trọng `maxAttempts > 0`.
  - `maxAttempts=0` là vô hạn.
  - getter `attempt` phản ánh số lần `next()` đã tiêu thụ.
- **Tài liệu liên quan:** [`../lifecycle.md`](../lifecycle.md), [`../configuration.md`](../configuration.md), [`../troubleshooting.md`](../troubleshooting.md), [`./config.md`](./config.md), [`./voice-keeper.md`](./voice-keeper.md), [`./bot-instance.md`](./bot-instance.md).
