#!/usr/bin/env bash
set -euo pipefail

echo "=================================================="
echo "  码迹 CodeTrail · Ubuntu 24.04 一键部署脚本"
echo "=================================================="

APP_DIR="/opt/codetrail"
APP_USER="codetrail"
REPO_URL="https://github.com/User234lululu/tiaozhanbei.git"
MIRROR_URL="https://gh-proxy.com/https://github.com/User234lululu/tiaozhanbei.git"

echo "[1/6] 检查基础运行环境 (Python 3, venv, gcc, git)..."
if command -v python3 >/dev/null 2>&1 && command -v gcc >/dev/null 2>&1 && command -v git >/dev/null 2>&1 && dpkg -s python3-venv >/dev/null 2>&1; then
  echo "基础环境已就绪，跳过 apt 安装。"
else
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq python3 python3-venv python3-pip gcc git curl
fi

echo "[2/6] 创建低权限运行用户 ${APP_USER}..."
if ! id -u "${APP_USER}" >/dev/null 2>&1; then
  useradd -r -m -s /usr/sbin/nologin "${APP_USER}"
fi

echo "[3/6] 拉取或更新项目源码到 ${APP_DIR}..."
git config --global --add safe.directory "${APP_DIR}" || true
if [ -d "${APP_DIR}/.git" ]; then
  if git -C "${APP_DIR}" fetch --depth 1 "${REPO_URL}" main; then
    git -C "${APP_DIR}" reset --hard FETCH_HEAD
  else
    echo "GitHub 直连失败，自动切换镜像源拉取更新..."
    git -C "${APP_DIR}" fetch --depth 1 "${MIRROR_URL}" main
    git -C "${APP_DIR}" reset --hard FETCH_HEAD
  fi
else
  rm -rf "${APP_DIR}"
  if ! git clone --depth 1 "${REPO_URL}" "${APP_DIR}"; then
    echo "GitHub 直连超时，自动切换镜像源拉取..."
    git clone --depth 1 "${MIRROR_URL}" "${APP_DIR}"
  fi
fi

echo "[4/6] 创建 Python 虚拟环境并安装 FastAPI/Uvicorn（阿里云镜像）..."
if [ ! -d "${APP_DIR}/.venv" ]; then
  python3 -m venv "${APP_DIR}/.venv"
fi
"${APP_DIR}/.venv/bin/pip" install -q -i https://mirrors.aliyun.com/pypi/simple/ --trusted-host mirrors.aliyun.com -r "${APP_DIR}/requirements.txt"

echo "[5/6] 初始化多课程题库并预载 3 门课示例数据..."
mkdir -p "${APP_DIR}/data"
"${APP_DIR}/.venv/bin/python" - <<'PY'
import sys
sys.path.insert(0, "/opt/codetrail")
from app import db, sample_data, metrics, rules
db.init_db()
conn = db.get_connection()
cnt = conn.execute("SELECT COUNT(*) FROM session").fetchone()[0]
if cnt == 0:
    res = sample_data.load_sample_data(conn, "all")
    print("Preloaded sample sessions:", res)
else:
    print("Existing sessions preserved:", cnt)
conn.commit()
conn.close()
PY

chown -R "${APP_USER}:${APP_USER}" "${APP_DIR}"

echo "[6/6] 配置并启动 systemd 守护服务（80 端口，开机自启）..."
cat >/etc/systemd/system/codetrail.service <<EOF
[Unit]
Description=CodeTrail Multi-Course Learning Analytics Service
After=network.target

[Service]
Type=simple
User=${APP_USER}
Group=${APP_USER}
WorkingDirectory=${APP_DIR}
Environment="CODETRAIL_CLOUD_MODE=1"
ExecStart=${APP_DIR}/.venv/bin/uvicorn app.main:app --host 0.0.0.0 --port 80 --workers 1
Restart=always
RestartSec=3
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable codetrail
systemctl restart codetrail

sleep 2
if curl -fsS http://127.0.0.1/api/status >/dev/null; then
  echo ""
  echo "=================================================="
  echo "  部署成功！服务已 24 小时后台运行（含在线 gcc 沙盒）"
  echo "  访问地址：http://123.57.141.241"
  echo "=================================================="
else
  echo "[异常] 服务未通过健康检查，最近日志："
  journalctl -u codetrail -n 25 --no-pager
  exit 1
fi
