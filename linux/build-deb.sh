#!/bin/sh
# 从源码包构建 Debian 包（无需 dpkg-deb，纯 Python 标准库）。
# 用法：在源码包根目录执行  sh linux/build-deb.sh
set -e

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(dirname -- "$HERE")
VERSION=$(sed -n 's/^VERSION = "\(.*\)"$/\1/p' "$HERE/make_deb.py" | head -1)
OUTPUT="$ROOT/dist/readbook-modern_${VERSION}_all.deb"

echo "==> 构建 Debian 包：$OUTPUT"
python3 "$HERE/make_deb.py"

echo "==> 完成"
echo "    安装包：sudo apt install $OUTPUT"
echo "    或调试：dpkg-deb -x $OUTPUT /tmp/rbcheck"
