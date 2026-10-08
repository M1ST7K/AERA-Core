# Project skills

| Skill / agent                                                           | Source                                                                                                                                                  | License                                            |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `aera-telegram-bot`                                                     | AERA (this repository)                                                                                                                                  | —                                                  |
| `tg-rich-messages`, `tg-rich-digest`, `tg-rich-streaming`               | [serejaris/telegram-skills](https://github.com/serejaris/telegram-skills) @ `30353ba` (python tests removed)                                            | MIT, `_licenses/serejaris-telegram-skills.LICENSE` |
| `telegram-bot`, `telegram-mini-app`, agent `telegram-security-reviewer` | [daniilganiev/telegram-dev](https://github.com/daniilganiev/telegram-dev) @ `9facb10` (skills only; its hooks, TON and payment skills are not vendored) | MIT, `_licenses/daniilganiev-telegram-dev.LICENSE` |

Third-party skills were reviewed before vendoring: their scripts contact only
`api.telegram.org`, read the bot token from an environment variable, run no shell commands and
send no data elsewhere. Re-review the diff when updating them.
