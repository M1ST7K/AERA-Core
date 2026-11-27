---
name: aera-visual-studio
description: Produce AERA images and carousels — memes, morning explainer carousels, X/Threads images, covers — with controlled typography, rights tracking and per-platform crops. Use whenever a post needs a picture (every static post does).
---

# Visual Studio (spec §6)

Every image has a job: hook, proof, explanation, recognisable situation or a standalone gag.

1. Find live references (feeds, author pages, comments); reverse-search origin when needed. Record source URL, author,
   terms. Public ≠ licensed: unclear rights → analysis only, create an original with a different composition.
2. Choose type: own photo/illustration, original AI visual, licensed asset, allowed remix, chart/diagram.
   Never present a generated news scene as a real photo; label AI reconstructions; no fake screenshots.
3. 2–3 concepts for strong posts; pick where text and image complement each other.
4. **Text is rendered by code, not by an image generator:**
   `python3 .claude/content-factory/render/card.py spec.json out_dir` (Inter / DejaVu, 1080×1350 default; it fails
   on overflow). Check Cyrillic, line breaks (no dangling prepositions — use a non-breaking space), contrast, margins,
   faces, hands, logos, artefacts, mobile crop.
5. Sizes: Instagram post 4:5 (1080×1350), carousel one size; X/Threads/Telegram: preview crop without losing the gag.
   Different platforms may get different executions of one idea — never auto-reuse one image everywhere.
6. Upload finals to Cloudinary `aera/posts/<content_id>/` (existing account) and attach
   `asset: {url, rights: "original|licensed:<ref>|remix:<permission>", alt}` to the variant.

Paid generators (Seedance, Kling, Veo, Runway, fal) only if already connected or approved by the owner; choose by own
test samples, price and license. ElevenLabs/Cloudinary generation spends credits — never retry a generation call blindly.
