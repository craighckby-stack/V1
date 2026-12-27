#!/usr/bin/env python3
"""Extract every <style>...</style> block from a reference HTML and write the
concatenated CSS to <output_dir>/global.css.

Usage:
    python extract_html_style.py <html_path> <output_dir> [--name FILE]

The output file name defaults to global.css so it slots straight into the
ppt skill's `<work_dir>/slides/global.css` convention. Pass --name to override.
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path
from typing import List

# Public constant for the style regex (preserve name)
STYLE_RE: re.Pattern[str] = re.compile(r"<style\b[^>]*>(.*?)</style>", re.DOTALL | re.IGNORECASE)

# Constants for default output file name and separator
DEFAULT_CSS_NAME: str = "global.css"
CSS_SEPARATOR: str = "\n\n"


def extract_style_blocks(html_text: str) -> List[str]:
    """Return a list of CSS code extracted from <style> blocks."""
    return [m.group(1) for m in STYLE_RE.finditer(html_text)]


def _read_html_file(path: Path) -> str:
    """Read the entire HTML file as UTF‑8 text, replacing errors."""
    return path.read_text(encoding="utf-8", errors="replace")


def _write_css_file(output_dir: Path, name: str, css: str) -> None:
    """Write the concatenated CSS to a file inside ``output_dir``."""
    (output_dir / name).write_text(css, encoding="utf-8")


def main() -> int:
    """Parse arguments, extract CSS, and write it to the output directory."""
    ap = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    ap.add_argument("html_path", type=Path, help="path to source HTML file")
    ap.add_argument("output_dir", type=Path, help="directory to write the CSS into")
    ap.add_argument("--name", default=DEFAULT_CSS_NAME,
                    help="output CSS file name (default: global.css)")
    args = ap.parse_args()

    if not args.html_path.is_file():
        print(f"error: {args.html_path} is not a file", file=sys.stderr)
        return 2

    html_text = _read_html_file(args.html_path)
    blocks = extract_style_blocks(html_text)
    if not blocks:
        print(f"error: no <style> blocks found in {args.html_path}", file=sys.stderr)
        return 1

    args.output_dir.mkdir(parents=True, exist_ok=True)
    css = CSS_SEPARATOR.join(b.strip() for b in blocks)
    _write_css_file(args.output_dir, args.name, css)
    print(f"wrote {args.output_dir / args.name} ({len(css)} bytes from {len(blocks)} <style> block(s))")
    return 0


if __name__ == "__main__":
    sys.exit(main())