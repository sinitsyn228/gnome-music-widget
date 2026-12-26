# Music Widget

Виджет «сейчас играет» для рабочего стола GNOME Shell. Управляет Spotify через MPRIS.

- обложка, название и исполнитель;
- кнопки назад, плей/пауза (с плавным превращением иконки) и вперёд;
- плавный прогресс-бар: клик или перетаскивание для перемотки.

Виджет лежит в левом верхнем углу основного монитора и виден, только когда запущен Spotify.

## Установка

Нужен GNOME Shell 51.

```sh
git clone https://github.com/sinitsyn228/gnome-music-widget \
  ~/.local/share/gnome-shell/extensions/music-widget@local
```

Перелогинься (на Wayland это обязательно), затем:

```sh
gnome-extensions enable music-widget@local
```

## Лицензия

MIT
