"""Готовит иконки Undertow из `build/icon.png`.

Зачем скрипт: ICO-файл нельзя собирать «руками» из BMP-кадров. Внутри ICO
DIB-кадр хранит высоту ВДВОЕ больше реальной (вторая половина — маска
прозрачности), иначе Windows рисует иконку растянутой по вертикали, а оболочка
может показать заглушку «нет иконки». Раньше кадры писались самодельным
кодом без этой поправки — exe-иконка и кнопка на панели задач выглядели
сплюснутыми. Теперь кадры пишет Pillow (`bitmap_format="bmp"` сам дублирует
высоту и добавляет AND-маску, как требует формат).

Запуск: python scripts/make-icons.py
"""
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "build" / "icon.png"
ICO = ROOT / "build" / "icon.ico"
WINDOW_PNG = ROOT / "build" / "window-256.png"
TRAY_PNG = ROOT / "build" / "tray-16.png"

# 256 в ICO тоже пишем DIB-кадром: Windows его понимает, а PNG-кадры в ICO
# декодируются не всеми сборками Chromium/оболочки.
SIZES = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]


def main() -> None:
    src = Image.open(SRC).convert("RGBA")
    if src.size != (1024, 1024):
        src = src.resize((1024, 1024), Image.LANCZOS)

    frames = [src.resize(size, Image.LANCZOS) for size in SIZES]
    base = frames[-1]
    base.save(
        ICO,
        format="ICO",
        sizes=SIZES,
        append_images=frames[:-1],
        bitmap_format="bmp",
    )
    print(f"icon.ico: {ICO.stat().st_size} bytes, {len(SIZES)} DIB-кадров 16…256")

    frames[-1].save(WINDOW_PNG, format="PNG")
    frames[0].save(TRAY_PNG, format="PNG")
    print(f"{WINDOW_PNG.name}, {TRAY_PNG.name}: ok")


if __name__ == "__main__":
    main()
