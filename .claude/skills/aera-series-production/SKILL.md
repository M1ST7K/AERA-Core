---
name: aera-series-production
description: Produce the approved AERA week-1 video series (21 episodes on Reels, TikTok, YouTube Shorts) — Hook Lab, episode cards, storyboard, render with Remotion/FFmpeg, and full video QC — without changing the approved plot, order, characters or style. Use for any episode, hook, cover or video export task.
---

# Series production and Hook Lab (spec §2, §7)

> **Scope since 28.11 (docs/media, V7):** see the routing table in `aera-content-factory`. Where this skill conflicts
> with `docs/media/*` or the V7 workbook (meme quotas, hourly X/Threads, week-1 series), `docs/media` and V7 win.

Series characters, styles and storyboards belong to this desk only and never appear in static posts.

The series is **untouchable**: `plan/week1.json` (21 episodes, 30.11–06.12, 09:00/13:00/19:00). Allowed: better
first frame, edit, legibility, sound, visual gag, caption, platform localisation. Forbidden: new plot, swapped
episode, extra lunch episode from «Контент-план», promises of sequels not in the plan, a number in the first seconds
if it hurts the hook.

**Blocker check first:** the detailed scripts, characters and voices live in the Excel sheet «План» (rows 2–22). If
`config.workbook.sha256` is `null`, do not invent scripts: work only on hooks/covers as proposals, mark the slot
blocked and ask the owner for the file. When the file arrives: record path + sha256 in `config/factory.json`, fill
`episodes[].script` from the sheet verbatim, never overwrite the source.

## Hook Lab → `data/hooks.json`

Hook = first frame + action + sound + text + expectation. For each episode ≥3 openings: visual, line/plot, contrast or
sound. Choose by fit to the approved script and a 1–2 s clarity test; never publish three duplicate videos to test.
Mechanics: pattern interrupt, in medias res, POV, honest curiosity gap, word/picture contrast, concrete detail,
deadpan, escalation, twist, status flip, visual riddle, sound accent, natural loop, result before explanation,
dramatic irony. Never "watch till the end" instead of a reason. Hooks never lie.

## Episode card

episode_id, plan link, goal, audience insight, references, hooks + chosen one and why, storyboard with timecodes
(hook ≤2 s, 4 scenes ≈7 s, ≈30 s voice-over), lines, sounds, edit, ending + CTA, link to series, captions and covers per
platform, rights and models used, QC.

Series bible: Артём (owner), Алина (marketer), Олег (head of sales), Вася (manager), AERA (narrator, voice Maxim), the
cat (original recurring witness — not a copy of any existing mascot). Keep looks/character consistent across styles
(Ронин 2D, кукольная сказка, 3D-кукла, плоская иллюстрация).

## Render and QC

Master 9:16 1080×1920, H.264 + AAC, 30 fps, safe zones for all three UIs, no foreign watermarks. Edit with Remotion +
FFmpeg; TTS via the already connected ElevenLabs only within approved credits. QC on the **final render**:
`ffprobe` (resolution, fps, codecs, duration), `ffmpeg -vf blackdetect` (no black frames), loudness (`loudnorm`
print ≈ −14 LUFS), spelling of captions, sync, cover, music rights per platform, synthetic-media labels.
Product claims in scripts (free access, integrations, audio deletion) are checked against real AERA features; an
unconfirmed claim is replaced and the reason logged.
