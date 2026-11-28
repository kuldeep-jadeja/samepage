#!/usr/bin/env python3
"""Render the README artwork in assets/src/ to PNG with headless Chrome.

  python3 tools/render_assets.py

Writes assets/banner-{light,dark}.png and assets/how-it-works-{light,dark}.png (at 2x),
and the 1024px icon used by the plugin manifest (.claude-plugin/icon.png, assets/icon.png)
from assets/logo.svg. Needs Chrome, Chromium or Edge. Fonts load from Google Fonts.
"""
import os
import pathlib
import shutil
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = ROOT / "assets" / "src"
PAGES = [("banner", 1280, 400), ("how-it-works", 1280, 500)]
WINDOWS_BROWSERS = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
]
MAC_BROWSERS = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]


def chrome():
    for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"):
        path = shutil.which(name)
        if path:
            return path
    for path in WINDOWS_BROWSERS + MAC_BROWSERS:
        if os.path.exists(path):
            return path
    sys.exit("Chrome, Chromium or Edge is needed.")


def shoot(url, width, height, out, scale=2, transparent=False):
    args = [
        chrome(), "--headless=new", "--disable-gpu", "--hide-scrollbars",
        "--allow-file-access-from-files", f"--force-device-scale-factor={scale}",
        f"--window-size={width},{height}", f"--screenshot={out}",
        "--virtual-time-budget=6000",  # let the web fonts arrive before the shot
    ]
    if transparent:
        args.append("--default-background-color=00000000")
    subprocess.run(args + [url], check=True, capture_output=True)
    print("wrote", os.path.relpath(out, ROOT))


def main():
    for page, width, height in PAGES:
        url = (SRC / f"{page}.html").as_uri()
        for theme in ("light", "dark"):
            out = ROOT / "assets" / f"{page}-{theme}.png"
            shoot(url + ("#dark" if theme == "dark" else ""), width, height, str(out))
    icon = ROOT / "assets" / "icon.png"
    shoot((SRC / "icon.html").as_uri(), 1024, 1024, str(icon), scale=1, transparent=True)
    shutil.copy(icon, ROOT / ".claude-plugin" / "icon.png")
    print("wrote .claude-plugin/icon.png")


if __name__ == "__main__":
    main()
