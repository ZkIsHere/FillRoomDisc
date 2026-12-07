# Triển khai (Deployment)

Tài liệu này hướng dẫn triển khai FillRoomDisc trên Linux VPS (khuyến nghị Ubuntu/Debian) cho môi trường chạy dài 24/7. Ứng dụng là **một process Node.js chạy nhiều bot Discord**, không mở HTTP port, không có endpoint health/metrics; chỉ có log JSON stdout/stderr.

Xem thêm: [Cấu hình](./configuration.md), [Vòng đời runtime](./lifecycle.md), [Xử lý sự cố](./troubleshooting.md), [Phát triển](./development.md), [Kiến trúc](./architecture.md).

## 1. Yêu cầu

- Linux VPS (Ubuntu/Debian ví dụ trong tài liệu này).
- Node.js `>= 20` (theo `package.json.engines`).
- Quyền truy cập Internet outbound tới Discord (gateway/voice). **Không cần mở inbound port** cho ứng dụng.
- Bot token Discord hợp lệ (bot token, không phải user token).
- Bot đã được invite vào guild với quyền tối thiểu `ViewChannel` + `Connect` (invite URL: `scope=bot&permissions=1049600`).
- Discord IDs (`guild_id`, `voice_channel`) phải là snowflake string 17-20 chữ số và được quote trong YAML.

## 2. Chuẩn bị user và thư mục

Khuyến nghị chạy bằng user không phải root.

```bash
# Ubuntu/Debian
sudo apt update
sudo apt install -y git ca-certificates curl build-essential

# Tạo user hệ thống (không login)
sudo useradd --system --create-home --home-dir /opt/fillroomdisc --shell /usr/sbin/nologin fillroomdisc || true

# Hoặc nếu muốn user thường có home:
# sudo adduser --disabled-password --gecos "" fillroomdisc
```

Layout gợi ý:

```text
/opt/fillroomdisc/
  .env                  # secret (chmod 600)
  config/
    config.yaml         # config runtime (chmod 600)
  dist/                 # build output
  node_modules/
  package.json
  package-lock.json
```

Tạo thư mục config:

```bash
sudo mkdir -p /opt/fillroomdisc/config
sudo chown -R fillroomdisc:fillroomdisc /opt/fillroomdisc
```

## 3. Cài Node.js (>= 20)

Chọn một trong các cách sau.

### Cách A: NodeSource (phù hợp systemd)
```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
node -v
npm -v
```

### Cách B: nvm (tiện cho dev; cần lưu ý với systemd)
```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
# mở shell mới hoặc source nvm
nvm install 20
nvm use 20
node -v
```

**Lưu ý systemd + nvm:** service chạy non-interactive nên thường không load nvm. Nếu dùng nvm, đặt `ExecStart` tới đường dẫn Node tuyệt đối (ví dụ `/home/fillroomdisc/.nvm/versions/node/v20.x.y/bin/node ...`) hoặc cài Node system-wide.

## 4. Cài đặt mã nguồn và build

Ví dụ triển khai từ bản copy mã nguồn (hoặc git clone):

```bash
sudo -u fillroomdisc -H bash -lc '
  cd /opt/fillroomdisc
  # Nếu dùng git: git clone <repo> .
  npm ci
  npm run build
'
```

Ghi chú:
- `npm ci` cài đúng theo `package-lock.json` (ổn định cho production).
- `npm run build` chạy `tsc -p tsconfig.build.json` và tạo `dist/`.
- Không cần cài `@discordjs/opus` native.

## 5. Cấu hình và secret

### 5.1. Tạo `.env`
```bash
sudo -u fillroomdisc -H bash -lc 'cd /opt/fillroomdisc && cp .env.example .env'
sudo chmod 600 /opt/fillroomdisc/.env
sudo chown fillroomdisc:fillroomdisc /opt/fillroomdisc/.env
```

Ví dụ `.env`:
```dotenv
DISCORD_BOT_1_TOKEN=your-real-bot-token-1
DISCORD_BOT_2_TOKEN=your-real-bot-token-2
# Optional: LOG_LEVEL=info
```

Quy tắc quan trọng:
- `.env` được auto-load khi khởi động bởi `src/index.ts` và `src/cli.ts` (`dotenv.config({ quiet: true })`).
- Biến môi trường thực đã có **thắng** giá trị trong `.env`. `.env` chỉ điền biến còn thiếu.
- `LOG_LEVEL` env chỉ là fallback cho runtime khi không truyền `--log-level`; level thực tế theo bot/global config (`global.log_level` / `bots[].log_level`).

### 5.2. Tạo `config/config.yaml`
```bash
sudo -u fillroomdisc -H bash -lc 'cd /opt/fillroomdisc && cp config/config.example.yaml config/config.yaml'
sudo chmod 600 /opt/fillroomdisc/config/config.yaml
sudo chown fillroomdisc:fillroomdisc /opt/fillroomdisc/config/config.yaml
```

Chỉnh các trường bắt buộc:
- `global.guild_id` / `bots[].guild_id` (snowflake string, quote)
- `global.voice_channel` / `bots[].voice_channel` (snowflake string, quote)
- `bots[].token` (khuyến nghị `${DISCORD_BOT_1_TOKEN}`)

### 5.3. Validate trước khi chạy
```bash
sudo -u fillroomdisc -H bash -lc '
  cd /opt/fillroomdisc
  npm run check
'
```

Hoặc rõ ràng hơn:
```bash
sudo -u fillroomdisc -H bash -lc '
  cd /opt/fillroomdisc
  npx tsx src/cli.ts --check-config --config config/config.yaml
'
```

Lệnh này **không kết nối Discord**. Nó chỉ load/expand env/validate/resolve config và in summary đã redact token.

## 6. Chạy thủ công (smoke test)

```bash
sudo -u fillroomdisc -H bash -lc '
  cd /opt/fillroomdisc
  node dist/index.js --config config/config.yaml
'
```

Quan sát log JSON:
- `Starting FillRoomDisc voice runtime`
- `Discord login successful; bot is online`
- `Voice connection ready`
- `Startup complete`

Dừng bằng `Ctrl+C` (SIGINT) để kiểm tra graceful shutdown (`Shutting down`, `Shutdown complete`).

## 7. Triển khai bằng systemd (khuyến nghị)

Tạo file `/etc/systemd/system/fillroomdisc.service`:

```ini
[Unit]
Description=FillRoomDisc - keep Discord bots in voice channels 24/7
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=fillroomdisc
Group=fillroomdisc
WorkingDirectory=/opt/fillroomdisc
Environment=NODE_ENV=production
# Optional: load env file (dotenv cũng auto-load .env trong WorkingDirectory)
# EnvironmentFile=/opt/fillroomdisc/.env
ExecStart=/usr/bin/node dist/index.js --config config/config.yaml
Restart=always
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=15
# Logs go to journald (stdout/stderr JSON from pino)
StandardOutput=journal
StandardError=journal
# Hardening cơ bản (tùy môi trường)
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

Lệnh quản lý:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now fillroomdisc
sudo systemctl status fillroomdisc
sudo journalctl -u fillroomdisc -f
```

Restart sau khi cập nhật config/binary:

```bash
sudo systemctl restart fillroomdisc
sudo journalctl -u fillroomdisc -n 100 --no-pager
```

Ghi chú:
- `WorkingDirectory` quan trọng vì `.env` auto-load theo cwd và đường dẫn config mặc định là `config/config.yaml`.
- `KillSignal=SIGTERM` phù hợp với graceful shutdown của app (app cũng xử lý SIGINT).
- `TimeoutStopSec=15` lớn hơn timeout shutdown nội bộ 10s của app.
- Nếu Node không nằm ở `/usr/bin/node`, dùng đường dẫn tuyệt đối đúng.

## 8. Triển khai bằng PM2

### 8.1. Cài PM2
```bash
sudo npm install -g pm2
pm2 -v
```

### 8.2. Tạo `ecosystem.config.cjs`

Đặt file tại `/opt/fillroomdisc/ecosystem.config.cjs` (hoặc thư mục deploy):

```js
module.exports = {
  apps: [
    {
      name: 'fillroomdisc',
      cwd: '/opt/fillroomdisc',
      script: 'dist/index.js',
      args: '--config config/config.yaml',
      interpreter: 'node',
      autorestart: true,
      watch: false,
      max_restarts: 20,
      min_uptime: '30s',
      restart_delay: 5000,
      kill_timeout: 15000,
      env: {
        NODE_ENV: 'production',
        // LOG_LEVEL: 'info' // optional fallback; bot/global config log_level still controls per-bot logger level
      },
    },
  ],
};
```

Chạy:

```bash
cd /opt/fillroomdisc
pm2 start ecosystem.config.cjs
pm2 status
pm2 logs fillroomdisc
pm2 save
pm2 startup
```

Lệnh `pm2 startup` sẽ in ra lệnh cần chạy với quyền phù hợp (tùy distro/init system).

### 8.3. PM2 log rotation
```bash
pm2 install pm2-logrotate
pm2 set pm2-logrotate:max_size 10M
pm2 set pm2-logrotate:retain 14
pm2 set pm2-logrotate:compress true
pm2 set pm2-logrotate:workerInterval 60
```

Nếu dùng systemd/journald, ưu tiên journald + `journald` retention policy thay vì PM2 logs.

## 9. Cập nhật phiên bản an toàn

Quy trình gợi ý (downtime ngắn):

```bash
cd /opt/fillroomdisc
sudo systemctl stop fillroomdisc   # hoặc: pm2 stop fillroomdisc

# cập nhật code (git pull hoặc copy artifact)
sudo -u fillroomdisc -H git pull --ff-only

sudo -u fillroomdisc -H npm ci
sudo -u fillroomdisc -H npm run build
sudo -u fillroomdisc -H npm run check

sudo systemctl start fillroomdisc   # hoặc: pm2 start fillroomdisc
sudo journalctl -u fillroomdisc -n 100 --no-pager
```

Lưu ý:
- Luôn chạy `npm run check` trước khi start lại.
- Nếu có thay đổi schema config, cập nhật `config/config.yaml` theo `config/config.example.yaml` và docs.
- Không có cơ chế hot-reload config.

## 10. Xoay token (token rotation)

1. Tạo/regenerate token mới trong Discord Developer Portal.
2. Cập nhật giá trị trong `.env` (hoặc secret manager/env của service).
3. Giữ quyền file `.env` là `600`.
4. Restart service để process đọc token mới:
   ```bash
   sudo systemctl restart fillroomdisc
   ```
5. Kiểm tra log `Discord login successful; bot is online` và không có `TokenInvalid`.
6. Không commit token vào git. `config/config.yaml` và `.env` đã nằm trong `.gitignore`.

## 11. Logging, retention, monitoring

### Logging
- App log JSON ra stdout/stderr.
- systemd: dùng `journalctl -u fillroomdisc`.
- pm2: `pm2 logs fillroomdisc` (cần rotation).

### Retention
- journald: cấu hình `/etc/systemd/journald.conf` (`SystemMaxUse`, `SystemKeepFree`, `MaxRetentionSec`) theo policy.
- pm2: dùng `pm2-logrotate`.

### Monitoring tối thiểu
- Theo dõi process còn chạy (systemd `active (running)` / pm2 `online`).
- Theo dõi exit code và restart loop.
- Alert khi thấy:
  - `All configured bots are in a fatal state; exiting so a supervisor can restart or alert`
  - `Fatal login error; not retrying this bot...`
  - `Voice reconnect attempts exhausted...`
  - `Unhandled promise rejection; shutting down`
  - `Uncaught exception; shutting down`

Không có endpoint `/health` hay metrics Prometheus; nếu cần healthcheck bên ngoài, giám sát qua supervisor + log.

## 12. Bảo mật & mạng

- Không mở inbound port cho app.
- Chỉ cần outbound Internet tới Discord.
- Chạy bằng user riêng, không root.
- `chmod 600` cho `.env` và `config/config.yaml`.
- Không chia sẻ token qua chat/ticket/log.
- Token trong CLI summary được mask; log object redact field token.

## 13. Chạy nhiều instance / nhiều config

Có thể chạy nhiều process nếu cần tách cấu hình (ví dụ môi trường khác nhau), nhưng cần lưu ý:
- Mỗi bot token là một danh tính Discord; **không chạy hai process cùng dùng một token**.
- Mỗi instance dùng file config riêng:
  ```bash
  node dist/index.js --config config/prod-a.yaml
  node dist/index.js --config config/prod-b.yaml
  ```
- Với systemd, tạo unit riêng (`fillroomdisc-a.service`, `fillroomdisc-b.service`) và `WorkingDirectory`/`ExecStart` phù hợp.
- Với pm2, thêm nhiều app entry hoặc nhiều ecosystem file.

## 14. Ghi chú Windows (dev)

Trên Windows (PowerShell), dùng cho phát triển/local:
```powershell
npm install
Copy-Item .env.example .env
Copy-Item config\config.example.yaml config\config.yaml
# sửa .env và config/config.yaml
npm run check
npm run dev
```

Biến env trong PowerShell (tạm thời cho session):
```powershell
$env:DISCORD_BOT_1_TOKEN='...'
$env:DISCORD_BOT_2_TOKEN='...'
```

Production khuyến nghị Linux + systemd/pm2.

## 15. Checklist production

- [ ] Node `>= 20` đã cài.
- [ ] User non-root (`fillroomdisc`) đã tạo.
- [ ] `npm ci` và `npm run build` thành công.
- [ ] `config/config.yaml` tồn tại, IDs được quote, không có key lạ.
- [ ] `.env` chứa token thật, quyền `600`.
- [ ] `npm run check` pass.
- [ ] Smoke test `node dist/index.js --config config/config.yaml` thấy `Voice connection ready`.
- [ ] systemd/pm2 đã cấu hình auto-restart.
- [ ] `WorkingDirectory`/`cwd` đúng để `.env` auto-load.
- [ ] Log retention/rotation đã cấu hình.
- [ ] Không mở inbound port; outbound Discord OK.
- [ ] Quy trình token rotation và cập nhật phiên bản đã được ghi nhận.
