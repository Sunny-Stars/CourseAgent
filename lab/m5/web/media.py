"""Convert bounded input to text and compact image previews. No paths are taken from documents."""
import base64
import io
import json
import sys
import warnings

from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = 25_000_000
warnings.simplefilter("error", Image.DecompressionBombWarning)
data = sys.stdin.buffer.read(8 * 1024 * 1024 + 1)
if not data or len(data) > 8 * 1024 * 1024:
    raise ValueError("input size")


def preview(image):
    if image.width * image.height > 25_000_000:
        raise ValueError("pixel count")
    image.thumbnail((1750, 1750))
    rgba = ImageOps.exif_transpose(image).convert("RGBA")
    frame = Image.new("RGB", rgba.size, "white")
    frame.paste(rgba, mask=rgba.getchannel("A"))
    with io.BytesIO() as buf:
        frame.save(buf, "JPEG", quality=88, subsampling=0)
        return base64.b64encode(buf.getvalue()).decode("ascii")


if data.startswith(b"%PDF-"):
    import pypdfium2 as pdfium
    pages = []
    images = []
    with pdfium.PdfDocument(data) as pdf:
        count = len(pdf)
        for index in range(min(count, 50)):
            page = pdf[index]
            try:
                tp = page.get_textpage()
                text = tp.get_text_range().strip()[:16000]
                tp.close()
                if text:
                    pages.append(f"[p.{index + 1}] " + text)
                if index == 0 or (not text and len(images) < 2):
                    scale = min(2, 1600 / max(page.get_size()))
                    if not 0 < scale <= 2:
                        raise ValueError("page geometry")
                    bitmap = page.render(scale=scale)
                    images.append({"page": index + 1, "jpeg": preview(bitmap.to_pil())})
                    bitmap.close()
            finally:
                page.close()
            if sum(map(len, pages)) >= 120000:
                break
    doc = dict(text="\n".join(pages)[:120000], pages=count, images=images)
else:
    with Image.open(io.BytesIO(data), formats=["PNG", "JPEG", "GIF", "WEBP", "BMP"]) as im:
        doc = dict(text="", pages=1, images=[{"page": 1, "jpeg": preview(im)}])
print(json.dumps(doc, ensure_ascii=True))
