# Tài liệu FillRoomDisc

Thư mục này chứa tài liệu vận hành và phát triển cho FillRoomDisc. Tài liệu được viết bằng tiếng Việt; tên file, lệnh, field config, và log message giữ nguyên tiếng Anh khi cần chính xác.

## Đọc theo vai trò

### Người dùng / người setup bot

1. [../README.md](../README.md) — tổng quan, quick start, lệnh chạy.
2. [configuration.md](./configuration.md) — cấu hình YAML, biến môi trường, validation.
3. [lifecycle.md](./lifecycle.md) — bot hoạt động/reconnect thế nào khi chạy 24/7.
4. [troubleshooting.md](./troubleshooting.md) — xử lý lỗi thường gặp.

### Operator / triển khai production

1. [configuration.md](./configuration.md) — cấu hình đúng và an toàn.
2. [deployment.md](./deployment.md) — chạy bằng process manager / service.
3. [lifecycle.md](./lifecycle.md) — hiểu trạng thái, retry, shutdown.
4. [troubleshooting.md](./troubleshooting.md) — chẩn đoán qua log.

### Developer

1. [architecture.md](./architecture.md) — mô hình thành phần và data flow.
2. [development.md](./development.md) — setup dev, test, quy ước.
3. [components/](./components/) — chi tiết từng module.
4. [lifecycle.md](./lifecycle.md) — state machine và edge cases.

## Mục lục tài liệu

| File | Mục đích |
|---|---|
| [../README.md](../README.md) | Điểm vào chính: mục tiêu dự án, quick start, cách chạy, cấu trúc, security, giới hạn. |
| [architecture.md](./architecture.md) | Kiến trúc tổng thể: process model, component diagram, data flow, isolation, dependency, trade-off. |
| [configuration.md](./configuration.md) | Tham chiếu config đầy đủ: schema, defaults, precedence, env expansion, validation, ví dụ, lỗi thường gặp. |
| [lifecycle.md](./lifecycle.md) | Vòng đời runtime: startup, login/connect/reconnect, watchdog, keep-alive, fatal/shutdown, timeline mẫu. |
| [troubleshooting.md](./troubleshooting.md) | Checklist xử lý sự cố theo triệu chứng (config, token, permission, voice disconnect...). |
| [deployment.md](./deployment.md) | Hướng dẫn chạy production (process manager, env/config, logging, restart strategy). |
| [development.md](./development.md) | Ghi chú phát triển: cấu trúc code, lệnh typecheck/test/build/check, quy ước thay đổi. |

## Tài liệu theo component

| Component | File | Nội dung |
|---|---|---|
| Config loader/validator | [components/config.md](./components/config.md) | Schema, merge, validation, masking. |
| CLI | [components/cli.md](./components/cli.md) | Flag parsing, check/dry-run, exit code. |
| Runtime entrypoint | [components/runtime.md](./components/runtime.md) | Startup/shutdown, signal/crash handling. |
| Logger | [components/logger.md](./components/logger.md) | Pino logger, redact, child logger. |
| Backoff | [components/backoff.md](./components/backoff.md) | Công thức backoff, jitter, reset. |
| Error helpers | [components/errors.md](./components/errors.md) | Phân loại fatal/transient, redaction. |
| Silence stream | [components/silence.md](./components/silence.md) | Opus silence keep-alive stream. |
| Voice keeper | [components/voice-keeper.md](./components/voice-keeper.md) | Join voice, watchdog, reconnect, player. |
| Bot instance | [components/bot-instance.md](./components/bot-instance.md) | Gateway lifecycle, supervisor loop, integration với VoiceKeeper. |

## Ghi chú phạm vi

- Các tài liệu mô tả hành vi dựa trên mã nguồn hiện tại trong `src/`.
- Dự án không có HTTP server/control plane. Trạng thái vận hành được quan sát qua log.
- Một số file tài liệu (đặc biệt `troubleshooting`, `deployment`, `development`, `components/*`) có thể được cập nhật bởi các phase/agent khác; index này chỉ đóng vai trò điều hướng.