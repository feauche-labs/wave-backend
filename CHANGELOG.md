# Changelog

## [1.2.0](https://github.com/feauche-labs/wave-backend/compare/v1.1.1...v1.2.0) (2026-12-03)


### Добавлено

* wave — консоль Remnawave, проверка сервера, копия и восстановление, остановка и запуск, правка настроек, новая версия в меню ([5ecd3d0](https://github.com/feauche-labs/wave-backend/commit/5ecd3d0afcbe8fa74c3c5e82a42ca3729af49d71))
* установка Wave одной командой — скрипт wave.sh и команда wave (домен, обновление, логи, туннель) ([171c5a1](https://github.com/feauche-labs/wave-backend/commit/171c5a14e8bffbadecc146645ef3c327f9ca1e29))

## [1.1.1](https://github.com/feauche-labs/wave-backend/compare/v1.1.0...v1.1.1) (2026-12-03)


### Исправлено

* сборка и проверка обновлений Wave без ключа для открытых репозиториев; инструкция установки без ключей ([14e85fd](https://github.com/feauche-labs/wave-backend/commit/14e85fda7722704ca1e6301d41662164c308c7b6))

## [1.1.0](https://github.com/feauche-labs/wave-backend/compare/v1.0.0...v1.1.0) (2026-11-30)


### Добавлено

* add includeInSrrRules field to host commands and models ([9c8c591](https://github.com/feauche-labs/wave-backend/commit/9c8c591601c9965105f9350a045abbde3bec4033))
* Limiter (движок remnawave-limiter внутри панели), история метрик нескольких нод, устройство в отчётах торрент-блокера ([1299651](https://github.com/feauche-labs/wave-backend/commit/129965107112e05185e6e617210bf6c94b8239d0))
* Limiter может отключать подписки автоматически — хранилище панели сохраняет данные на диск; проверка перед включением автоматического режима ([989b6bd](https://github.com/feauche-labs/wave-backend/commit/989b6bd5b191b4c430d5a7d79a55f4b6c9dc3888))
* версия Wave вместо номера Remnawave и проверка наших обновлений ([f70e608](https://github.com/feauche-labs/wave-backend/commit/f70e6081726724b218856d658d693e886fa5438e))
* настройки из .env в панели, резервные копии, журнал действий, мастер первой настройки ([3c31526](https://github.com/feauche-labs/wave-backend/commit/3c31526c8fb55609b78e18f7190a706cfda5af45))


### Исправлено

* missing rule name includeInSrrRules ([586a3ad](https://github.com/feauche-labs/wave-backend/commit/586a3adb54d01ed37e3e8e26e2b40ed16a2a3ea0))
* patch sirv ([b400234](https://github.com/feauche-labs/wave-backend/commit/b400234c9be4f1cd9cab26a046298cd162af9e44))
* prevent pre-auth request body DoS ([6f89148](https://github.com/feauche-labs/wave-backend/commit/6f89148f019dba59486f1d042eb711d6ce220ff1))
* restrict certificates file reads ([51a3218](https://github.com/feauche-labs/wave-backend/commit/51a321810ed07a5bcef1e80e40f5b1c4e46efe98))


### Изменено

* копии доступны только панели; история трафика, ссылки подписки и метрики — снова только в .env ([4b17eb8](https://github.com/feauche-labs/wave-backend/commit/4b17eb8d3440ef5d3c7cf7d154424c3d18720a69))
* название Wave вместо Remnawave, из OAuth2 только Telegram ([f3dcbe1](https://github.com/feauche-labs/wave-backend/commit/f3dcbe1d99a91aa28917a6d053d9205f02b400d3))
* язык панели для сервера, Telegram-уведомления на русском ([8015834](https://github.com/feauche-labs/wave-backend/commit/8015834b71994880f10b7db012033de0a79f97af))

## 1.0.0 (2026-10-30)


### Добавлено

* своя сборка Wave из Remnawave ([2c64406](https://github.com/feauche-labs/wave-backend/commit/2c64406d075844bc8addad11dbb6a1bcc62fed0e))
