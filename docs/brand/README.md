# Brand assets

## Mark

A Λ whose right stroke breaks off and continues as an orange dot: the one number that moved,
which AERA noticed. Ink `#0b0c10` on cream `#f2eee6`, signal orange `#ff805c`. Cream is the
primary background.

| File                                            | Use                                                                                                           |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `aera-mark.svg` / `aera-mark-cream.svg`         | Mark on light / dark backgrounds, 40 px and up                                                                |
| `aera-mark-small.svg`                           | Heavier stroke and bigger dot for 16–32 px (favicons, tiles)                                                  |
| `aera-wordmark.svg` / `aera-wordmark-cream.svg` | Logotype ΛERΛ. drawn from the mark's strokes; the dot ends the word. Use it alone, without the mark beside it |
| `aera-app-icon.svg` / `aera-app-icon-small.svg` | Cream rounded tile with the mark                                                                              |

Never recolour the dot, never add a crossbar to the Λ, never put the mark next to the wordmark
(the wordmark already carries the signal).

## Telegram

- `telegram-description-picture-640x360.png`: static picture shown in an empty chat before /start.
- `telegram-description-animation-640x360.mp4` (preferred) / `.gif`: the same picture as a seamless
  loop. The mark stays still; the signal dot beats twice and sends out two fading rings every 2.4 s.
- `telegram-bot-avatar-640.png`: bot profile photo (Telegram crops it to a circle).

Upload: @BotFather → /mybots → the bot → Edit Bot → Edit Description Picture (PNG, or the MP4/GIF
for the animation) and Edit Botpic (avatar).

Sources: `src/brand.py` holds the geometry; `src/kern.py` sets the wordmark's letter positions
optically (equal white area between each pair of letters, counters depth-limited), so the diagonal
Λ, the open E and the round R read as evenly spaced; `src/header.py` renders the picture, `src/loop.py` the
animation frames (`telegram-description-picture.html` is its static output, rendered at 640×360).
