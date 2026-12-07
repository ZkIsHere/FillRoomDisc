# Silence keep-alive (`src/bot/silence.ts`)

## 1. Mục đích

`src/bot/silence.ts` cung cấp một `Readable` stream phát các frame Opus silence lặp vô hạn. Mục tiêu là giữ phiên voice “active” bằng cách phát audio rất nhỏ nhưng hợp lệ, không cần ffmpeg, không cần encoder native ở tầng ứng dụng.

Thành phần này được `VoiceKeeper` dùng khi `keep_alive.enabled = true`.

## 2. Vị trí & phụ thuộc

- **Đường dẫn:** `src/bot/silence.ts`
- **Import nội bộ:** không.
- **Phụ thuộc ngoài (Node):** `node:stream` (`Readable`).
- **Được dùng bởi:** `src/bot/VoiceKeeper.ts` (`new SilenceStream()` + `createAudioResource(..., { inputType: StreamType.Opus })`).
- **Tài liệu liên quan:** [`./voice-keeper.md`](./voice-keeper.md), [`../lifecycle.md`](../lifecycle.md), [`../troubleshooting.md`](../troubleshooting.md).

## 3. API công khai

```ts
export const SILENCE_FRAME: Buffer; // Buffer.from([0xf8, 0xff, 0xfe])
export const DEFAULT_SILENCE_INTERVAL_MS = 20;

export interface SilenceStreamOptions {
  /** Milliseconds between frames. Defaults to DEFAULT_SILENCE_INTERVAL_MS. */
  intervalMs?: number;
  /** Frame to emit. Defaults to SILENCE_FRAME. */
  frame?: Buffer;
}

export class SilenceStream extends Readable {
  constructor(options?: SilenceStreamOptions);
  override _read(): void;
  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void;
}
```

| Symbol | Tham số | Trả về / Throws | Ghi chú |
| --- | --- | --- | --- |
| `SILENCE_FRAME` | — | `Buffer` 3 byte | Frame Opus DTX/silence chuẩn: `0xF8 0xFF 0xFE` (20ms). |
| `DEFAULT_SILENCE_INTERVAL_MS` | — | `20` | Một frame mỗi 20ms. |
| `SilenceStream` | `options.intervalMs?`, `options.frame?` | Stream | Vô hạn cho đến khi destroy/end do consumer. |
| constructor | như trên | `RangeError` nếu `intervalMs` không phải số hữu hạn dương; `TypeError` nếu `frame` không phải `Buffer` | Mặc định dùng `SILENCE_FRAME` và `DEFAULT_SILENCE_INTERVAL_MS`. |

## 4. Hành vi chi tiết

### 4.1. Frame và cadence

- Frame mặc định: `Buffer.from([0xf8, 0xff, 0xfe])` — 3 byte, Opus DTX/silence hợp lệ.
- Mỗi frame đại diện khoảng 20ms silence.
- Cadence mặc định: mỗi 20ms push 1 frame (`setTimeout`).

### 4.2. Vòng đời Readable

```mermaid
stateDiagram-v2
  [*] --> Scheduled: constructor -> scheduleNext()
  Scheduled --> Pushed: timer fires
  Pushed --> Scheduled: push() == true
  Pushed --> Paused: push() == false (backpressure)
  Paused --> Scheduled: _read() called
  Scheduled --> Destroyed: _destroy()
  Paused --> Destroyed: _destroy()
  Destroyed --> [*]
```

Chi tiết:

- Constructor gọi `super()` rồi `scheduleNext()` ngay. Stream bắt đầu tick sớm; sau backpressure sẽ dựa vào `_read()` để tiếp tục.
- `scheduleNext()` chỉ đặt timer khi `!stopped` và chưa có timer đang chờ.
- Khi timer chạy: clear handle, nếu `stopped` thì thôi; gọi `this.push(this.frame)`.
  - Nếu `push()` trả `true`: buffer chưa đầy => lên lịch frame tiếp theo.
  - Nếu `push()` trả `false`: backpressure => **không** lên lịch tiếp; Node sẽ gọi `_read()` khi consumer đã đọc bớt.
- `_read()` gọi `scheduleNext()` để tiếp tục sau pause.
- `_destroy(error, callback)`: đặt `stopped = true`, clear timer, gọi `callback(error)`.

### 4.3. Backpressure

Stream không tích luỹ frame vô hạn. Khi consumer đọc chậm, `Readable.push()` trả `false` và stream dừng tự schedule cho đến `_read()`. Đây là cơ chế backpressure chuẩn của Node streams.

### 4.4. Dọn dẹp

- `destroy()` (từ Readable) dẫn tới `_destroy()`.
- Timer pending được `clearTimeout`.
- Không còn `push()` sau khi stopped.

### 4.5. Vì sao không cần ffmpeg/native Opus encoder?

`SILENCE_FRAME` đã là packet Opus hợp lệ sẵn. `VoiceKeeper` bọc stream này bằng:

```ts
createAudioResource(new SilenceStream(), {
  inputType: StreamType.Opus,
  silencePaddingFrames: 0,
});
```

Do đó pipeline chỉ cần đẩy frame Opus đi; không cần sinh PCM, không cần ffmpeg, không cần encode opus ở ứng dụng. (Runtime vẫn cần các dependency voice/Opus phù hợp của stack Discord voice; nhưng không cần encoder cho keep-alive silence frame này.)

## 5. Tương tác

| Bên gọi | Cách dùng | Hợp đồng |
| --- | --- | --- |
| `VoiceKeeper.ensurePlayer()/startSilence()` | Tạo `new SilenceStream()` cho mỗi lần cần start/restart silence | Mỗi resource/player lifecycle có thể nhận stream mới; stream cũ được dừng khi player/connection teardown hoặc destroy tự nhiên. |
| `@discordjs/voice` | Đọc stream như audio resource Opus | Stream phải phát Buffer frame hợp lệ theo nhịp đều. |

Không có tương tác mạng trực tiếp.

## 6. Trạng thái & lỗi

- State nội bộ: `intervalMs`, `frame`, `timer`, `stopped`.
- Không có fatal/retry state; lỗi chỉ có ở constructor:
  - `RangeError("intervalMs must be a positive finite number, got ...")`
  - `TypeError("frame must be a Buffer")`
- Khi bị destroy, stream ngừng phát frame.

## 7. Ghi chú vận hành / bảo mật

- Keep-alive này **độc lập với `is_muted`/`is_deaf`**. Bot có thể self-deaf/self-mute nhưng vẫn phát silence frame để giữ session active (theo thiết kế hiện tại).
- `keep_alive.enabled` do `VoiceKeeper` kiểm soát; khi tắt, `VoiceKeeper` không tạo/start silence.
- Frame rất nhỏ (3 byte / 20ms) nhưng vẫn là traffic liên tục; đây là chi phí có chủ đích để ổn định presence voice.
- Không chứa dữ liệu nhạy cảm.

## 8. Kiểm thử & tài liệu liên quan

- **Tests:** `tests/silence.test.ts`
  - frame mặc định đúng 3 byte `[0xf8,0xff,0xfe]`, interval mặc định 20ms.
  - emit 1 frame mỗi 20ms ở flowing mode.
  - hỗ trợ custom interval/frame.
  - dừng sau `destroy()`.
  - không crash khi backpressure (`push()` trả false).
  - reject interval không hợp lệ.
- **Tài liệu liên quan:** [`../lifecycle.md`](../lifecycle.md), [`../troubleshooting.md`](../troubleshooting.md), [`../architecture.md`](../architecture.md), [`./voice-keeper.md`](./voice-keeper.md).
