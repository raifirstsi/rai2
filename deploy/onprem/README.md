# RAI² Enterprise On-Premise Deployment (5-Minute Setup)

## 1. Cài đặt nhanh 1 dòng lệnh
```bash
bash deploy/onprem/install.sh --port 4190 --with-ollama --license-key "RAI2C1...."
```
- Script tự động sinh `RAI2_MASTER_KEK`, `OMB_SESSION_SECRET`, `RAI2_WEBHOOK_SECRET` vào `deploy/onprem/.env` với quyền `0600`.
- Hỗ trợ các cờ: `--port`, `--data-dir`, `--with-ollama`, `--license-key`, `--no-open`.

## 2. Backup & Restore 1 chạm
- Backup toàn bộ volume `/var/lib/rai2` hoặc xuất gói mã hóa `.rai2enc.json` từ **CEO Governance Console**.
- Kiểm tra sức khỏe dịch vụ qua `GET /healthz` và `GET /readyz`.
