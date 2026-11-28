---
name: aera-meme-lab
description: Write genuinely funny AERA posts — evening «Мем дня», X/Threads quick posts, single-image memes — using the meme protocol, the owner's Taste Engine and an independent anti-cringe gate. Use whenever a slot needs humor, a meme, visual comedy or a viral hook.
---

# Meme Lab (spec §4, §4.1, §4.2)

> **Scope since 28.11 (docs/media, V7):** see the routing table in `aera-content-factory`. Where this skill conflicts
> with `docs/media/*` or the V7 workbook (meme quotas, hourly X/Threads, week-1 series), `docs/media` and V7 win.

Original and remix jokes are built with the `aera-humor-engine` skill first; this lab supplies the meme protocol and
the Taste Engine context for it.

Comedy starts with a precise observation, an unexpected contradiction and timing — not with a punchline.
Read `data/taste.json` first (owner references, rules, stop signals). Static humour follows
`aera-static-editorial`: no series characters, no office/CRM default, one image unless a swipe adds a turn.

## Protocol for each humor slot

1. One live observation confirmed by ≥2 signals (trend card) or an explicit evergreen.
2. One human thought, no ad vocabulary.
3. Five **different mechanics**, not synonyms: observation · visual absurd · deadpan · genre parody
   (memo, interrogation, press conference, talk show) · escalation. Others: anti-humor, post-irony, mockumentary,
   dramatic irony, status flip, expectation vs reality. Brainrot only when the audience gets it.
4. 2–3 visual sketches (aera-visual-studio). The picture must carry the joke; test it without the caption.
5. Independent review: run the `anti-cringe-reviewer` agent in a separate context, without telling it which
   variant the author prefers. Score 0–2 on recognition, surprise, naturalness, visual, share
   (name the concrete friend). Pass ≥ 8/10 and no zero. Store as `variant.antiCringe` with reviewer ≠ author;
   `cf ready` enforces it.
6. Drop the weak ones; check the winner for 1–2 s clarity and naturalness. Native captions per platform.
7. All weak → search again or take an approved reserve. Never publish filler.

Questions per reference: who laughs and from what experience; what exactly is funny; what the viewer gets before
the text; which friend gets it forwarded; what part is trend vs universal; can we keep the mechanism with our own
situation, characters and frames.

Humor carousel (rare, only when the swipe is the joke): slide 1 works alone; each next slide adds a turn; no "swipe to get the joke"; no mandatory ad slide.
X: denser and sharper. Threads: conversational. Never copy text 1:1 between platforms, no auto hashtags/CTA.

## Taste Engine updates

Add owner-rated examples to `taste.json` (`rating.owner`), editor predictions to `rating.editor`, real reactions to
`rating.audience` after 24/72 h. Never present your opinion as the owner's. Change a rule only after repeated
evidence; keep confidence and exceptions.

Stop signals: see `taste.json.stopSignals` (anecdote punchline, «тот самый момент», fake screenshot, joke on tragedy,
explaining the joke, decorative stock photo, borrowing without rights).
