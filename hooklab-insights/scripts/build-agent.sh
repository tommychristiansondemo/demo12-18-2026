#!/usr/bin/env bash
# Builds agent/dist/agent.zip: main.py + arm64 / Python 3.13 wheels (AgentCore Runtime code deployment; no Docker needed).
set -euo pipefail
cd "$(dirname "$0")/../agent"
rm -rf dist build && mkdir -p build dist
python3 -m pip install -q --no-compile --target build --platform manylinux2014_aarch64 --python-version 3.13 --implementation cp --only-binary=:all: -r requirements.txt
cp main.py scoring.py build/
find build -name "__pycache__" -type d -prune -exec rm -rf {} + ; find build -name "*.pyc" -delete
(cd build && python3 -c "import shutil; shutil.make_archive('../dist/agent','zip','.')")
ls -la dist/agent.zip
