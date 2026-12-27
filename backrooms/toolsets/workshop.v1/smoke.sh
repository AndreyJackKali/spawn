#!/bin/sh
# Shows that the tools in this image work. It runs as the user "room", with no
# network, and leaves nothing behind.
set -eu
# One thing on a line: a failure in front of && would not end this script.
here=$(mktemp -d)
trap 'rm -rf "$here"' EXIT
cd "$here"
# Programs that keep a cache keep it here.
export HOME="$here" MPLCONFIGDIR="$here/mpl" XDG_CACHE_HOME="$here/cache" XDG_CONFIG_HOME="$here/config"
say() { printf 'ok: %s\n' "$1"; }

[ "$(id -un)" = room ]
[ "$(id -u)" != 0 ]; say "it runs as room"
[ "$(sudo -n id -un)" = root ]; say "room may use sudo"
[ "$(https_proxy=http://10.0.0.1 sudo -n sh -c 'echo "$https_proxy"')" = http://10.0.0.1 ]; say "sudo keeps the way out"
[ -w /workspace ]; say "/workspace can be written"
[ ! -s /etc/machine-id ] || [ "${SPAWN_IN_MACHINE:-}" = 1 ]; say "the image has no machine id"
if ls /etc/ssh/ssh_host_* >/dev/null 2>&1; then echo "the image has host keys" >&2; exit 1; fi; say "the image has no host keys"

git init -q project
cd project
git -c user.name=room -c user.email=room@example.invalid commit -q --allow-empty -m start
[ "$(git log --format=%s)" = start ]; say "Git"
printf '#include <stdio.h>\nint main(void) { puts("built"); return 0; }\n' > hello.c
cc -Wall -Werror -o hello hello.c
[ "$(./hello)" = built ]; say "a C compiler"
python3 -m venv --without-pip venv
[ "$(venv/bin/python -c 'import json, ssl, sqlite3; print(6 * 7)')" = 42 ]; say "Python"
python3 -m pip --version >/dev/null; say "pip"
[ "$(node -e 'require("node:sqlite"); console.log(6 * 7)' 2>/dev/null)" = 42 ]; say "Node.js"
npm --version >/dev/null; say "npm"
printf '{"a":[1,2]}' | jq -e '.a[1] == 2' >/dev/null; say "jq"
printf 'one\ntwo\n' > text
[ "$(rg -c two text)" = 1 ]; say "ripgrep"
zip -q a.zip text
rm text
unzip -q a.zip
[ "$(sed -n 1p text)" = one ]; say "zip"

# Two seconds of picture and sound, as a file that any player opens.
ffmpeg -v error -f lavfi -i testsrc2=size=320x180:rate=24:duration=2 -f lavfi -i sine=frequency=440:duration=2 -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest film.mp4
[ "$(ffprobe -v error -select_streams v -show_entries stream=codec_name,width,height,nb_frames -of csv=p=0 film.mp4)" = h264,320,180,48 ]; say "FFmpeg makes a video"
ffmpeg -v error -ss 0.5 -to 1.5 -i film.mp4 -c:v libx264 -c:a aac cut.mp4
[ "$(ffprobe -v error -select_streams v -show_entries stream=nb_frames -of csv=p=0 cut.mp4)" = 24 ]; say "FFmpeg cuts to the frame"

# Four clicks, half a second apart, found again within a twentieth of a second.
sox -q -n -r 44100 -b 16 click.wav synth 0.02 square 1200 vol 0.8 pad 0 0.48
sox -q click.wav clicks.wav repeat 3
[ "$(soxi -D clicks.wav | cut -c1-3)" = 2.0 ]; say "SoX makes sound"
aubioonset -i clicks.wav > onsets
python3 - <<'PY'
found = [float(line) for line in open("onsets") if line.strip()]
assert all(any(abs(at - want) < 0.05 for at in found) for want in (0.5, 1.0, 1.5)), found
PY
say "aubio finds the beats"

# A page with words, and the words back from the page: from the file, and from its picture.
printf '<h1 style="font: 40px DejaVu Sans">BACKROOM 42</h1>' > page.html
weasyprint -q page.html page.pdf
pdftotext page.pdf - | grep -q 'BACKROOM 42'; say "a page becomes a PDF, and its text is read"
pdftoppm -r 150 -png page.pdf page
tesseract page-1.png scan >/dev/null 2>&1
grep -q 'BACKROOM 42' scan.txt; say "Tesseract reads a scan"
printf '# Title\n\nWords.\n' | pandoc -f markdown -o words.docx
[ "$(pandoc -t plain words.docx | tail -1)" = Words. ]; say "Pandoc writes and reads a Word file"
python3 -c 'import openpyxl; book = openpyxl.Workbook(); book.active["A1"] = 42; book.save("s.xlsx"); assert openpyxl.load_workbook("s.xlsx").active["A1"].value == 42'; say "a spreadsheet"

# One changed area in a picture, and nothing outside of it.
magick -size 64x64 xc:white before.png
magick before.png -fill black -draw 'rectangle 10,10 19,19' after.png
python3 - <<'PY'
from PIL import Image, ImageChops
import numpy
changed = ImageChops.difference(Image.open("before.png").convert("RGB"), Image.open("after.png").convert("RGB"))
assert changed.getbbox() == (10, 10, 20, 20) and int((numpy.array(changed).sum(axis=2) > 0).sum()) == 100
PY
say "ImageMagick, Pillow and NumPy"
exiftool -q -overwrite_original -Artist=room after.png
[ "$(exiftool -s3 -Artist after.png)" = room ]; say "ExifTool"
printf '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="red"/></svg>' > a.svg
rsvg-convert -o a.png a.svg
[ "$(magick identify -format '%wx%h' a.png)" = 40x20 ]; say "an SVG becomes a picture"
printf 'digraph { a -> b }' | dot -Tsvg | grep -q '<svg'; say "Graphviz"
python3 -c 'import matplotlib; matplotlib.use("Agg"); import matplotlib.pyplot as plot; plot.plot([1, 3, 2]); plot.savefig("chart.png")'
[ "$(head -c 4 chart.png | tail -c 3)" = PNG ]; say "a chart"

# The browser's own sandbox needs a real machine. A container on a build server has none.
box=--no-sandbox
if [ "${SPAWN_IN_MACHINE:-}" = 1 ]; then box=--enable-sandbox; fi
printf '<title>t</title><button onclick="document.title=1">x</button><script>document.querySelector("button").click(); document.body.append("done " + 6 * 7)</script>' > app.html
chromium --headless "$box" --disable-gpu --disable-dev-shm-usage --user-data-dir="$here/browser" --dump-dom "file://$here/project/app.html" > dom 2>/dev/null
grep -q 'done 42' dom; say "Chromium runs a page"
chromium --headless "$box" --disable-gpu --disable-dev-shm-usage --user-data-dir="$here/browser" --window-size=640,480 --screenshot=page-shot.png "file://$here/project/app.html" 2>/dev/null
[ "$(magick identify -format '%wx%h' page-shot.png)" = 640x480 ]; say "Chromium takes its picture"

# A part of 20 by 10 by 5 millimetres, then the way a printer would make it.
printf 'side = 20;\ncube([side, 10, 5]);\n' > part.scad
openscad -q -o part.stl part.scad
grep -q '20 10 5' part.stl; say "OpenSCAD draws a part"
prusa-slicer --export-gcode --output part.gcode part.stl >/dev/null 2>&1
grep -q '^G1 ' part.gcode; say "PrusaSlicer prepares the print"

# A small hill, shaded.
printf 'ncols 4\nnrows 4\nxllcorner 0\nyllcorner 0\ncellsize 10\n0 0 0 0\n0 20 20 0\n0 20 40 0\n0 0 0 0\n' > hill.asc
gdaldem hillshade -q hill.asc shade.tif
python3 -c 'from osgeo import gdal; gdal.UseExceptions(); seen = gdal.Open("shade.tif"); assert (seen.RasterXSize, seen.RasterYSize) == (4, 4)'; say "GDAL shades a map"

# A program for a small chip, run without the chip.
cat > sensor.c <<'C'
#include <avr/interrupt.h>
#include <avr/io.h>
#include <avr/sleep.h>
static void put(char c) { while (!(UCSR0A & (1 << UDRE0))) { } UCSR0A |= 1 << TXC0; UDR0 = c; }
int main(void) {
  UBRR0L = 8; UCSR0B = 1 << TXEN0; UCSR0C = 3 << UCSZ00;
  for (const char *c = "count 42\n"; *c; c++) put(*c);
  while (!(UCSR0A & (1 << TXC0))) { }
  cli(); sleep_mode(); return 0;
}
C
avr-gcc -mmcu=atmega328p -DF_CPU=16000000UL -Os -o sensor.elf sensor.c
timeout 60 simavr -m atmega328p -f 16000000 sensor.elf > trace 2>&1 || true
grep -q 'count 42' trace; say "simavr runs a chip's program"

# Every package has to bring its license.
missing=0
for package in $(dpkg-query -W -f '${Package}\n'); do
  [ -e "/usr/share/doc/$package/copyright" ] || { echo "no license text: $package" >&2; missing=1; }
done
[ "$missing" = 0 ]; say "each Debian package has its license"
