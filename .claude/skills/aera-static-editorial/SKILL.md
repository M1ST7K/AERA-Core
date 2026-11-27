---
name: aera-static-editorial
description: Produce AERA standalone static posts (morning and evening Telegram/Instagram, X and Threads) as an independent media, following spec section 0.1 — real research first, idea before format, mostly single images across many visual families, no series characters, mandatory diversity and anti-cringe gates. Use for every non-video post, meme, infographic or image.
---

# Static editorial desk (spec §0.1)

This desk is separate from the video series. Never use the series characters (Артём, Алина, Олег, Вася, AERA
as narrator, the cat), their puppet/3D/Ronin styles, storyboard templates or the series CTA. The brand is the
author, not the hero; a post must work with no logo, no product and no sale.

## Owner directive 27.11 (overrides everything below where stricter)

This is a living meme media, not a designer content-pack. Neat ≠ interesting; minimal ≠ modern; an image ≠ a
visual idea. Minimalist cards are the exception (≤20% of the feed), never the default. Carousels ≤20%. Each 12
posts: ≥5 visual families, ≥4 jokes carried by the picture, ≥3 with verified current context, never more than 2
in a row from one generator/template (`style_source` in meta). Formats to mix: photo-memes, realistic or absurd
scenes, collages, cultural parodies (old-master paintings, film posters), meme posters, pseudo-screens (generic UI,
no real brand or person), notice/packaging parodies, animal memes, reaction images, editorial illustrations,
useful visuals. Forbidden: turning every observation into an infographic, one template with different texts, drawn
schematic objects when a scene is stronger, safe corporate humour, explaining the joke, invented trends.

**Procedure:** live references first → 10–20 ideas → distribute ideas across formats → previews → independent
anti-cringe review (it may reject anything) → pick the strongest. Answers must be concrete (emotion, what is
unexpected, who exactly gets it forwarded and why); "relatable" is not an answer.

**Image sources and limits (verified 27.11):** Cloudinary generation — 50 per month on the free plan (spent);
ElevenLabs image generation — a few per day on the free plan (krea-2-medium ≈182 credits, recraft flash ≈48);
public-domain art and photos from Wikimedia Commons (`Special:FilePath/<exact name>`; the API is rate-limited
behind the shared proxy) with attribution for CC BY/BY-SA; code (Pillow/OpenCV GrabCut) for typography, collages and
pseudo-screens. Paid upgrades need the owner.

## Pipeline (do every step, in order)

1. **Research.** Open what is actually reachable: the owner's feeds in a Claude in Chrome/Cowork session
   (observe only), otherwise public sources via WebSearch/web-fetch (news, Know Your Meme, Telegram, Reddit,
   TikTok Creative Center). Record 2–3 references with URL, source, date and why it works. If the feeds are not
   reachable, say so; never invent scrolling, links or metrics. Excel morning themes are orientation, not titles.
2. **Why would a person outside AERA care?** Recognise themselves, be surprised, learn, send to a named friend.
   If the only answer is "learns about the product", it is a commercial slot (max 2 of 10).
3. **Three different image concepts** (not three takes of one): e.g. a photo/absurd scene, a collage or object
   parody, a chart/diagram/illustration. Pick the one where the picture is the joke or the proof.
   Carousel only if slide 2 adds a turn; otherwise one image.
4. **Make the real image** and look at the final file. Text is drawn by code (Pillow/HTML), never by the image
   model. Photo-real scenes: Cloudinary `generate-image` with `model: {"family": "flux", "tier": "standard"}`
   or `{"id": "nano-banana-2-lite"}` — never the default (it resolves to a premium tier at 9 credits per image).
   Check `get-usage-details` first; the free plan has 50 generations. ElevenLabs credits are reserved for the
   series voice-over; Figma image generation is paid: both need the owner's approval.
5. **Diversity gate** against the last 10 materials of the platform:
   `node .claude/content-factory/bin/cf.mjs diversity candidate.json` with
   `content_id, platform, format_family (single|carousel|text), visual_family, topic_family, meme_mechanism,
promotional, contains_series_character, text, image_text, image_hash, source_urls`.
   Visual families: photo, photo-meme, collage, infographic, chart, typographic-meme, editorial-illustration,
   vector-illustration, parody. It blocks series characters, banned templates, two carousels in a row, same
   family/topic/mechanism as the previous post, <4 families or >2 promo or <5 non-sales topics in the last 10,
   <8 single images in the last 10 on X/Threads, >5 carousels in 14 Instagram posts.
6. **Independent review**: run the `anti-cringe-reviewer` agent in a separate context. It must answer: would I send
   this to a friend (who, why)? Does it make sense without the brand? Is it new compared with our feed? Is the
   picture the point or decoration? Pass ≥8/10 with no zero and no hard-rule violation.
7. Attach the variant with `meta` (same fields as step 5) and `antiCringe`, then `cf ready` — the ledger runs both
   gates again. After publishing, `cf content:add` the item so the next post sees it.

## Calibration (spec §0.1, ranges, not templates)

Morning: one photo with a useful observation, a diagram with verified data, an original illustration, a visual
experiment. Evening: single photo-meme, absurd original scene, collage, visual parody, one precise detail.
X/Threads: one strong image and a short standalone thought. The 27.11 control set lives in
`.claude/content-factory/data/taste.json` (owner/editor ratings).
