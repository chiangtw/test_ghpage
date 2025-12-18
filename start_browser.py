#!/usr/bin/env python3
# -*- coding: utf-8 -*-

"""
啟動本機簡易 HTTP server，並以瀏覽器開啟 index.html

使用方式：
    python start_hgnc_browser.py

預設會：
- 在目前這個程式所在目錄開 HTTP 伺服器
- 監聽 http://localhost:8000/
- 自動打開 http://localhost:8000/index.html
"""

import http.server
import socketserver
import threading
import webbrowser
import os
import sys
import time


DEFAULT_PORT = 8000


def run_server(directory: str, port: int):
    """在指定目錄啟動簡易 HTTP server。"""
    os.chdir(directory)
    handler = http.server.SimpleHTTPRequestHandler

    with socketserver.TCPServer(("", port), handler) as httpd:
        print(f"[INFO] Serving directory:\n       {directory}")
        print(f"[INFO] URL: http://localhost:{port}/")
        print("[INFO] 按 Ctrl+C 可中止程式。")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\n[INFO] 收到中止訊號，正在關閉伺服器...")
        finally:
            httpd.server_close()
            print("[INFO] 伺服器已關閉。")


def find_free_port(start_port: int = DEFAULT_PORT, max_tries: int = 10) -> int:
    """嘗試從 start_port 開始找可用的 port，最多 max_tries 次。"""
    for offset in range(max_tries):
        port = start_port + offset
        try:
            with socketserver.TCPServer(("", port), http.server.SimpleHTTPRequestHandler) as s:
                # 先關掉測試用 server，僅用來確認 port 可用
                return port
        except OSError:
            continue
    raise RuntimeError(f"找不到可用的 port（從 {start_port} 起連續 {max_tries} 個都被占用）")


def main():
    # 以程式所在的目錄當作 web root
    script_dir = os.path.dirname(os.path.abspath(__file__))
    index_path = os.path.join(script_dir, "index.html")

    if not os.path.exists(index_path):
        print(f"[ERROR] 找不到 index.html：{index_path}")
        print("請確認 start_hgnc_browser.py 與 index.html 在同一個資料夾。")
        sys.exit(1)

    try:
        port = find_free_port(DEFAULT_PORT)
    except RuntimeError as e:
        print(f"[ERROR] {e}")
        sys.exit(1)

    # 啟動 HTTP server（背景 thread）
    server_thread = threading.Thread(
        target=run_server,
        args=(script_dir, port),
        daemon=True,
    )
    server_thread.start()

    # 等一下 server 起來（保守 0.5 秒）
    time.sleep(0.5)

    # 打開瀏覽器
    url = f"http://localhost:{port}/index.html"
    print(f"[INFO] 正在開啟瀏覽器：{url}")
    try:
      webbrowser.open(url)
    except Exception as e:
      print(f"[WARN] 無法自動開啟瀏覽器：{e}")
      print(f"[INFO] 請手動在瀏覽器輸入：{url}")

    # 主執行緒維持運作，直到使用者 Ctrl+C
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        print("\n[INFO] 已收到中止指令，程式結束。")


if __name__ == "__main__":
    main()
