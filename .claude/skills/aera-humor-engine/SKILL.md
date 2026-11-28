---
name: aera-humor-engine
description: HUMOR ENGINE v1.0 — build AERA jokes from a comedic core (real observation → contradiction → assumption map → operators → 12–24 concepts in independent branches → 12 filters with a separate predictability branch → timing → format → language → blind review → render → learning). Use for every original or remix meme, joke, humorous post or video gag; curated reposts and morning educational posts do not need it.
---

# HUMOR ENGINE v1.1

> **Scope since 28.11 (docs/media, V7):** see the routing table in `aera-content-factory`. Where this skill conflicts
> with `docs/media/*` or the V7 workbook (meme quotas, hourly X/Threads, week-1 series), `docs/media` and V7 win.

**v1.1 (owner 28.11 after EXP-001: "лучше, но неудовлетворительно; снова один шаблон").** New hard checks:

- `forced_pun`, `jargon`, `news_already_funny`, `brevity` join the filter. Do not bolt a pun onto every news item;
  no professional jargon for the sake of a joke; when the fact itself is funny, show the fact and add nothing or
  only a human reaction; punchline ≤ 14 words, whole text ≤ 30.
- Every news claim is verified by `news-verifier` (`fact_check.{status: verified, verifier, sources}`) and is
  ≤ 10 days old (`observation.date`); evergreen observations set `observation.kind: evergreen`.
- `layout` is required and finals of one run use different layouts (`batchProblems`): text-only, tweet-style,
  caption-over-image, image-only, two-panel, chat, notice, ui-screen, list, video. "News on top, photo in the
  middle, joke at the bottom" is one layout, not a house style.
- HE-002 lesson (28.11): of 9 news items taken from Telegram aggregators only 1 was fully verified (Voyager-1,
  NASA); quotes, numbers and «ВОЗ продлевает детство» were distorted or invented. Aggregators are for spotting
  topics; the fact in a joke comes from the primary source found by `news-verifier`. Evergreen observations
  (behaviour, not news) need no fact check and are often stronger.
- Owner blind tests recognised our generated photos twice: by default no generated photos; use text, code-drawn
  layouts, public-domain images with clear rights. Others' memes are research material only — never reposted.

The comedic core comes first; picture, template, character and style come last. Every concept is a record in
`.claude/content-factory/data/humor.json` and moves through the stages with `cf humor:*`. The ledger refuses an
original/remix humor slot whose `variant.humor_id` has not passed every stage (`cf ready` runs
`productionProblems`). Curated items (`route: curate`) and morning educational posts skip the engine; the morning
desk is judged on surprise, new knowledge and verified facts.

```
node .claude/content-factory/bin/cf.mjs humor:add concepts.json        # stages 1–5 (premise checked on entry)
node .claude/content-factory/bin/cf.mjs humor:update H-xxxx patch.json # filter, predictability, timing, review, file
node .claude/content-factory/bin/cf.mjs humor:check H-xxxx             # what still blocks it
node .claude/content-factory/bin/cf.mjs humor:run <run_id>             # concepts / branches / survivors
node .claude/content-factory/bin/cf.mjs humor:experiment <id> [items.json]  # engine vs plain generation
```

## What the method rests on (and its limits)

- **Incongruity-resolution / GTVH** (Raskin 1985; Attardo & Raskin 1991): two overlapping, opposed scripts plus a
  logical mechanism that makes the switch feel valid → stages 2–3 and the Logic test.
- **Benign violation** (McGraw & Warren 2010, _Psychological Science_): a violation appraised as benign at the same
  moment (alternative norm, weak commitment, distance) → Taboo Tension is allowed only when the benign reading lands
  in the same beat; otherwise it is just offensive or just safe.
- **Greg Dean, _Step by Step to Stand-Up Comedy_**: list the setup's assumptions → Target Assumption → Connector
  (word, object, gesture read two ways) → Reinterpretation (the "second story"); the punch reveals it.
- **Generate-and-rank**: generate wide, rank by preferences. Large preference data (New Yorker captions, Zhang et
  al., NeurIPS 2024; Hessel et al., ACL 2023) show LLM captions trail top human ones and LLM ranking of humour is
  weak; professional comedians judged LLM material bland and safe (Mirowski et al., FAccT 2024). Therefore the
  author's own judgement never ranks: a separate predictor, a blind reviewer and finally the owner/audience do.
- Owner calibration 28.11 (CURATE is research-only; no reposts) (`data/references.json`, `data/taste.json`): found zoomer-public memes beat our polished
  generated photo + formula caption in every blind round. The engine has to beat that baseline, not a strawman.

## Stages

1. **Reality mining.** Read real material first: zoomer publics (`twitt_ota`, `thisfuckingmeme`, `MemDoze`,
   `thedankestmemes`, `itvbia`, `axaxanakanecta`, `NeuralShit`), news, comments, owner-sent posts. Extract
   contradictions, hypocrisy, unsaid thoughts, odd details, expectation vs reality, generations, words vs actions,
   public image vs motive, absurd digital life. Each observation keeps a `source_url`; no invented facts or trends.
2. **Premise.** `premise.{reality, expectation, contradiction, unspoken_truth, specific_detail}`. No contradiction →
   no joke; stop here.
3. **Assumption map.** `assumption_map.{target_assumption, connector, reinterpretation}` (Dean).
4. **Operators.** 1–3 from the list in `lib/humor.mjs` (misdirection, literalization, escalation, anthropomorphism,
   status-reversal, juxtaposition, overstatement, understatement, rule-of-three, recontextualization,
   dramatic-irony, hidden-motivation, register-shift, anti-climax, visual-contradiction, comic-specificity, callback,
   absurd-logic, taboo-tension, parody). Choose; never apply all.
5. **Multi-branch generation.** 12–24 concepts per run across independent branches (observational, satire,
   absurdism, post-irony, anti-humor, deadpan, social, visual, cultural-remix). Run branches as separate
   `comedy-writer` calls that do not see each other's output. Different mechanisms, not rewordings.
6. **Filter** (`filter.<test>.result = pass|fail` + note): predictability, substitution (swap the subject — still
   works? then it is generic), compression, explanation (needs explaining → fail), novelty (vs `content.json` and
   references), specificity, logic, visual, natural_language, punchline, context, meme_dna (would a zoomer public
   post it as is). **Predictability** is decided by the `humor-predictor` agent: it gets the setup without the
   punchline and lists its top guesses; if it hits the punchline, the concept fails (except deliberate anti-humor).
7. **Timing.** `timing.{first_seen, expectation, switch, amplifier}`; cut everything that delays the switch. Video:
   game of the scene — normal → unusual detail → logical development → escalation → payoff.
8. **Format** only now (`format`): photo, chat, collage, carousel, visual-scene, parody, screen-meme, short-text,
   video, absurd-visual, reaction-meme, found-artifact. The form serves the joke; no default designer card. Owner
   data: polished generated photos read as fake — prefer found-artifact energy, rough screenshots, real-looking
   amateur shots, or pure short text.
9. **Language.** Current Russian internet speech; slang and мат only when organic and platform-safe. Strip
   assistant phrasing, explanations, ads, forced punchlines. `final_text` is the exact text.
10. **Blind review.** `anti-cringe-reviewer` gets only the finished material and the minimal context — never the
    author's rationale (`blind_review.saw_author_rationale` must be false). It may reject all.
11. **Production.** Render the real file (code typography; local SDXL only as an execution tool), look at it,
    repeat the editorial check after render (`production.post_render_review`). No prompts or descriptions as output.
12. **Learning.** Owner labels and real metrics are added later (`owner_label`, `audience` cannot be written by
    agents). Compare the engine against plain generation with `humor:experiment` on the same task and the same
    number of items; until owner/audience data says so, do not claim the engine made anything funnier.

The video series and the week-1 schedule are not changed by this skill.
