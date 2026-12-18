#!/usr/bin/env python3
"""
make_tiles.py - genera piramides de teselas (deep zoom) para las escenas del visor.

Uso:
    python make_tiles.py scenes                  # procesa todas las escenas de la carpeta
    python make_tiles.py scenes/dsc07947         # procesa una sola escena
    python make_tiles.py scenes --tile-size 512 --format png --jobs 2

Para cada escena (carpeta con data.js):
  * Lee las imagenes referenciadas en data.js (campo "image" de cada elemento).
  * Genera <escena>/tiles/<nombre>_files/<nivel>/<col>_<fila>.<ext>  (esquema Deep Zoom).
  * Anade a cada elemento un campo "tiles" en data.js y data.json.
  * No toca los PNG originales.

Es idempotente: si una piramide ya existe y el original no ha cambiado, se salta.
Puedes volver a ejecutarlo despues de regenerar data.js con tu herramienta.

Dependencias:  pip install pyvips pyvips-binary
"""
import argparse
import json
import re
import shutil
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

try:
    import pyvips
except ImportError:
    sys.exit("Falta pyvips. Instala con:  pip install pyvips pyvips-binary")

FORMATS = {
    # nombre: (extension, opciones de guardado)
    "png": ("png", "[compression=4]"),             # sin perdida (por defecto)
    "webp-lossless": ("webp", "[lossless=true]"),   # sin perdida, mas pequeno que PNG
    "jpg": ("jpg", "[Q={q}]"),                      # con perdida
}


def slugify(name):
    s = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    return s or "img"


def load_data_js(path):
    text = path.read_text(encoding="utf-8")
    start = text.index("{")
    end = text.rindex("}")
    return json.loads(text[start:end + 1])


def save_data(scene, data):
    body = json.dumps(data, indent=4, ensure_ascii=False)
    (scene / "data.js").write_text("const data =\n" + body + "\n", encoding="utf-8")
    jpath = scene / "data.json"
    jpath.write_text(body + "\n", encoding="utf-8")


def iter_leaves(elements):
    for el in elements:
        if "elements" in el:
            yield from iter_leaves(el["elements"])
        else:
            yield el


def to_8bit(img):
    # Los navegadores muestran 8 bits por canal; evitamos tiles de 16 bits.
    if img.format in ("ushort", "uint"):
        shift = 8 if img.format == "ushort" else 24
        img = (img >> shift).cast("uchar")
    elif img.format == "short":
        img = (img.max(0) >> 7).cast("uchar")
    elif img.format in ("float", "double"):
        img = (img.max(0).min(1) * 255 + 0.5).cast("uchar")
    return img


def build_pyramid(src, dest_base, tile_size, fmt, quality):
    ext, opts = FORMATS[fmt]
    img = pyvips.Image.new_from_file(str(src), access="sequential")
    img = to_8bit(img)
    if img.bands == 2:
        img = img[0]
    suffix = "." + ext + opts.format(q=quality)
    img.dzsave(str(dest_base), tile_size=tile_size, overlap=0, suffix=suffix,
               layout="dz", depth="onepixel", strip=True)
    return img.width, img.height, ext


def process_image(job):
    scene, el, slug, args = job
    src = (scene / el["image"]).resolve()
    tiles_dir = scene / "tiles"
    tiles_dir.mkdir(exist_ok=True)
    dest_base = tiles_dir / slug
    stamp_path = tiles_dir / (slug + ".stamp.json")
    st = src.stat()
    want = {"src": el["image"], "size": st.st_size, "mtime": int(st.st_mtime),
            "tile_size": args.tile_size, "format": args.format,
            "quality": args.quality if args.format == "jpg" else None}

    if not args.force and stamp_path.exists():
        try:
            have = json.loads(stamp_path.read_text())
            if all(have.get(k) == v for k, v in want.items()) and (tiles_dir / (slug + "_files")).is_dir():
                return el, have["result"], "ya existe"
        except Exception:
            pass

    t0 = time.time()
    shutil.rmtree(tiles_dir / (slug + "_files"), ignore_errors=True)   # nada de restos de otra ejecucion
    w, h, ext = build_pyramid(src, dest_base, args.tile_size, args.format, args.quality)
    (tiles_dir / (slug + ".dzi")).unlink(missing_ok=True)               # el visor no usa el .dzi
    result = {"width": w, "height": h, "tileSize": args.tile_size, "overlap": 0,
              "format": ext, "url": "tiles/" + slug + "_files/"}
    stamp_path.write_text(json.dumps(dict(want, result=result)))
    return el, result, "%.1fs" % (time.time() - t0)


def find_scenes(path):
    if (path / "data.js").exists():
        return [path]
    return sorted(p.parent for p in path.glob("*/data.js"))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("path", help="carpeta 'scenes' o una escena concreta")
    ap.add_argument("--tile-size", type=int, default=512)
    ap.add_argument("--format", choices=sorted(FORMATS), default="png")
    ap.add_argument("--quality", type=int, default=95, help="solo para --format jpg")
    ap.add_argument("--jobs", type=int, default=2, help="imagenes en paralelo")
    ap.add_argument("--force", action="store_true", help="regenerar aunque ya existan")
    args = ap.parse_args()

    scenes = find_scenes(Path(args.path))
    if not scenes:
        sys.exit("No se ha encontrado ningun data.js en " + args.path)

    for scene in scenes:
        print("== %s" % scene)
        data = load_data_js(scene / "data.js")
        jobs, used = [], set()
        seen_src = {}
        for box in data.get("imageBoxes", []):
            for el in iter_leaves(box["elements"] if "elements" in box else [box]):
                if "image" not in el:
                    continue
                if el["image"] in seen_src:        # misma imagen usada dos veces
                    seen_src[el["image"]].append(el)
                    continue
                slug = base = slugify(Path(el["image"]).stem)
                n = 2
                while slug in used:
                    slug, n = "%s-%d" % (base, n), n + 1
                used.add(slug)
                seen_src[el["image"]] = [el]
                jobs.append((scene, el, slug, args))

        with ThreadPoolExecutor(max_workers=max(1, args.jobs)) as ex:
            for el, result, info in ex.map(process_image, jobs):
                for e in seen_src[el["image"]]:
                    e["tiles"] = result
                print("  %-40s %5dx%-5d %s" % (el["image"], result["width"], result["height"], info), flush=True)

        save_data(scene, data)
    print("Hecho.")


if __name__ == "__main__":
    main()
