"""Offline conversion of an already authorized page. No URL fetching."""
from pathlib import Path
import sys
sys.path.insert(0,str(Path(__file__).resolve().parent))
from crawl4ai_html2text import CustomHTML2Text

parser = CustomHTML2Text()
parser.ignore_links = True
parser.ignore_images = True
parser.body_width = 0
raw = sys.stdin.buffer.read(4_000_001)
if len(raw)>4_000_000:
    raise ValueError("page too large")
sys.stdout.buffer.write(parser.handle(raw.decode("utf8"))[:120001].encode("utf8"))
