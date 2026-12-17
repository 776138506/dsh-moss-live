from pathlib import Path
from PIL import Image, ImageDraw

root = Path(__file__).resolve().parents[1]
out = root / "assets" / "avatars"
out.mkdir(parents=True, exist_ok=True)
colors = ["#3D6FD6", "#169470", "#8554BB", "#D0628F", "#B88000", "#5B5CC7", "#167F84", "#CA6328", "#697382", "#B94F83"]
preview = Image.new("RGB", (128 * 5, 128 * 2), "white")
for index, color in enumerate(colors):
    image = Image.new("RGB", (128, 128), color)
    draw = ImageDraw.Draw(image)
    draw.ellipse((34, 20, 94, 80), fill="#F8FAFE")
    draw.ellipse((18, 73, 110, 143), fill="#F8FAFE")
    draw.arc((24, 30, 104, 108), 120, 420, fill="#20242B", width=6)
    draw.rounded_rectangle((19, 58, 31, 80), radius=5, fill="#20242B")
    draw.rounded_rectangle((97, 58, 109, 80), radius=5, fill="#20242B")
    draw.ellipse((49, 45, 53, 49), fill="#20242B")
    draw.ellipse((75, 45, 79, 49), fill="#20242B")
    draw.arc((51, 51, 77, 68), 15, 165, fill="#20242B", width=3)
    path = out / f"voice-{index}.png"
    image.save(path, optimize=True)
    preview.paste(image, ((index % 5) * 128, (index // 5) * 128))
    print(f"{path.name}: {path.stat().st_size} bytes")
preview_path = root.parent / "voice-avatar-preview.png"
preview.save(preview_path, optimize=True)
print(f"preview: {preview_path} ({preview_path.stat().st_size} bytes)")
