#!/usr/bin/env python3
"""Render text-led visuals with controlled typography (spec §6.5): never rely on an image
generator to draw Russian text. Input is a JSON spec; output is one JPEG per frame.

Spec: {"size": [1080, 1350], "frames": [{"bg": "#F4EFE6", "blocks": [
  {"text": "...", "size": 64, "weight": "bold|regular|mono", "color": "#16130F",
   "align": "left|center", "top": 120, "box": "#FFFFFF"}  # box draws a chat-bubble/card
]}]}
Usage: python3 card.py spec.json out_dir
"""
import json
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

FONTS = {
    "bold": "/usr/share/fonts/opentype/inter/Inter-Bold.otf",
    "regular": "/usr/share/fonts/opentype/inter/Inter-Regular.otf",
    "mono": "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
}
MARGIN = 88


def wrap(draw, text, font, width):
    lines = []
    for para in text.split("\n"):
        words, line = para.split(" "), ""
        for word in words:
            trial = f"{line} {word}".strip()
            if draw.textlength(trial, font=font) <= width:
                line = trial
            else:
                if line:
                    lines.append(line)
                line = word
        lines.append(line)
    return lines


def render_frame(frame, size):
    img = Image.new("RGB", size, frame.get("bg", "#F4EFE6"))
    draw = ImageDraw.Draw(img)
    y = MARGIN
    for block in frame["blocks"]:
        font = ImageFont.truetype(FONTS[block.get("weight", "regular")], block.get("size", 56))
        inner = size[0] - 2 * MARGIN - (64 if block.get("box") else 0)
        lines = wrap(draw, block["text"], font, inner)
        line_h = int(block.get("size", 56) * 1.25)
        y = block.get("top", y)
        height = line_h * len(lines)
        if block.get("box"):
            draw.rounded_rectangle([MARGIN, y - 28, size[0] - MARGIN, y + height + 20], 36, fill=block["box"])
        for line in lines:
            x = MARGIN + (32 if block.get("box") else 0)
            if block.get("align") == "center":
                x = (size[0] - draw.textlength(line, font=font)) / 2
            draw.text((x, y), line, font=font, fill=block.get("color", "#16130F"))
            y += line_h
        if y > size[1] - MARGIN:
            raise SystemExit(f"text overflows frame: {block['text'][:40]}")
        y += block.get("gap", 48)
    return img


def main():
    spec = json.loads(Path(sys.argv[1]).read_text())
    out = Path(sys.argv[2])
    out.mkdir(parents=True, exist_ok=True)
    size = tuple(spec.get("size", [1080, 1350]))
    for i, frame in enumerate(spec["frames"], 1):
        path = out / f"{i:02d}.jpg"
        render_frame(frame, size).save(path, quality=92)
        print(path)


if __name__ == "__main__":
    main()
