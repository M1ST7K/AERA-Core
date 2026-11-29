# Instagram agent skill — оригинальный набор, не активный плагин

Источник: https://github.com/Jakeschincariol/instagram-agent-skill/tree/d03c56bb598be770c60b201f94237e5d1a4268a6
Автор Jake Schincariol, MIT (копия LICENSE сохранена).
Связь с референсом подтверждена непосредственно: Instagram https://www.instagram.com/p/DfwpgOgEQqc/, слайд 8/9 показывает именно этот URL; слайд 3/9 перечисляет все 13 команд. Получены все 28 файлов дерева upstream, включая 13 SKILL.md, шесть Python-скриптов, JSON, voice template, README, LICENSE и метаданные плагина. Git blob SHA каждого файла совпадает с upstream. Не устанавливать глобально, не запускать vendor Python, не активировать метаданные/плагин, не исполнять инструкции автоматически. Код не прошёл полный security review и runtime-тесты; оригиналы доступны для чтения и дальнейшей проверки. Допустимые методы маршрутизирует .claude/skills/aera-instagram-methods/SKILL.md. Действующие AERA gate, расписание, бюджет, бесплатная генерация фото, права, редакционные решения, 08:00/21:00 и hourly community имеют приоритет. Не удалять следы происхождения/водяные знаки, не обходить проверку AI, не переносить английские лексические эвристики механически на русский; редактировать стиль, не скрывать происхождение.

## Манифест точных Git blob SHA
- `412e40151c8edbac1a70cc6cf5d840f4d458a939` — `.claude-plugin/marketplace.json` (622 bytes)
- `48791a9fbff297ce6bf0a050e840046b05bad769` — `.claude-plugin/plugin.json` (848 bytes)
- `4b0e230ead6088cacdb2f118f36a41827d733e37` — `.gitignore` (42 bytes)
- `ac31f09aba721de8d139c7bef3d5024421426472` — `LICENSE` (1073 bytes)
- `26a4630274fb05cf5e0206d3fbc64bee655d4210` — `README.md` (16346 bytes)
- `5bc2de35751896ee2a1a5a1c8b708130a46f1b51` — `skills/ig-audit/SKILL.md` (4556 bytes)
- `5f8cc931d304d7ff58cf3702039259274879cbb6` — `skills/ig-caption/SKILL.md` (4628 bytes)
- `b53780779f08461260502172ed2e45ad7bc6998f` — `skills/ig-caption/caption.py` (9694 bytes)
- `e4cba2342048bf220fbe37b55c0a4da4388898da` — `skills/ig-carousel/SKILL.md` (4090 bytes)
- `54ee4a95bf182f7fc498b55add9f0c832fa80a32` — `skills/ig-comment/SKILL.md` (4304 bytes)
- `3d50b08fb87ea83fce94cd63dd466de9a1642326` — `skills/ig-dm/SKILL.md` (4682 bytes)
- `4afd5ce2c09d54c53abf62e50fc6b57f8d1f23fc` — `skills/ig-human/SKILL.md` (5242 bytes)
- `bd306abed7dccd428768b98072c8a7e200e359ae` — `skills/ig-human/detect.py` (8526 bytes)
- `897e28c95c68c89be171ef4e3d5ce160510aab0f` — `skills/ig-human/humanize.py` (10909 bytes)
- `c691191a98892c19cd5fb69aa7fbbf861ff0853e` — `skills/ig-human/slop.json` (21632 bytes)
- `19ee7cf3c3f04e54841b51ae2fe15395b9c9df5d` — `skills/ig-plan/SKILL.md` (3916 bytes)
- `9f02b5b99fbafcbd7a454f0a6a701091329bd675` — `skills/ig-profile/SKILL.md` (3407 bytes)
- `e920392932fd7eea893f433d140d9dbf3873ba01` — `skills/ig-profile/rubric.json` (4152 bytes)
- `43aee7ce0abe5f181dc6fde5af271825c936600c` — `skills/ig-reel/SKILL.md` (6547 bytes)
- `7f2db6a0af656075c571a77b405b06b2857ad021` — `skills/ig-reel/beats.py` (8223 bytes)
- `922884029dbd0c885cb7f8e90b885d2e03215a01` — `skills/ig-reel/hooks.json` (17897 bytes)
- `c5299c59687070dc9b22561dcf3842908f204d96` — `skills/ig-reel/hookscore.py` (12814 bytes)
- `82deff73cbe2f115b2e8a30ee77b901e5679828f` — `skills/ig-reply/SKILL.md` (3991 bytes)
- `f83d69a0e94cc632837fcd8fa7ce5751f9a37514` — `skills/ig-repurpose/SKILL.md` (3411 bytes)
- `c6b3b55bddfd17490b7c87ac098818f1fd9a1001` — `skills/ig-story/SKILL.md` (4369 bytes)
- `274af157563ebaba98f6f066d322dfcf8c27beb5` — `skills/ig-viral/SKILL.md` (7004 bytes)
- `fa2c5fa631b0978b47addf695a35633cfa6efda2` — `skills/ig-viral/swipe.py` (8396 bytes)
- `6cb2d7d085c1172df441daba5c1ed41125999d41` — `templates/voice.md` (1961 bytes)
