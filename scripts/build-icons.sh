#!/bin/sh
# Renders the favicon set in public/ from two SVG sources, following
# https://evilmartians.com/chronicles/how-to-favicon-in-2021-six-files-that-fit-most-needs
#
#   public/icon.svg          the icon itself, clipped to an iOS-style squircle
#   icons/icon-maskable.svg  the same layers full-bleed, for Android's own mask
#                            and for apple-touch-icon.png, which iOS masks itself
#
# The other PNGs keep the squircle's transparent corners.
# Needs rsvg-convert and ImageMagick (brew install librsvg imagemagick).
set -eu
cd "$(dirname "$0")/.."

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

rsvg-convert -w 32 -h 32 public/icon.svg -o "$tmp/32.png"
magick "$tmp/32.png" public/favicon.ico
rsvg-convert -w 180 -h 180 icons/icon-maskable.svg -o public/apple-touch-icon.png
rsvg-convert -w 192 -h 192 public/icon.svg -o public/icon-192.png
rsvg-convert -w 512 -h 512 public/icon.svg -o public/icon-512.png
rsvg-convert -w 512 -h 512 icons/icon-maskable.svg -o public/icon-mask.png
