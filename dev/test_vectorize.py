#!/usr/bin/env python3
"""栅格转矢量工具的离线回归测试：python dev/test_vectorize.py。"""
import importlib.util
import pathlib
import struct
import subprocess
import sys
import tempfile
import unittest
import zlib
from types import SimpleNamespace

ROOT = pathlib.Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('vectorize', ROOT / 'tools' / 'vectorize.py')
v = importlib.util.module_from_spec(spec)
spec.loader.exec_module(v)


def png_chunk(kind, data):
    return (struct.pack('>I', len(data)) + kind + data
            + struct.pack('>I', zlib.crc32(kind + data) & 0xffffffff))


def make_png(path, w, h, color_type, depth, rows, palette=None, transparency=None):
    header = struct.pack('>IIBBBBB', w, h, depth, color_type, 0, 0, 0)
    chunks = [png_chunk(b'IHDR', header)]
    if palette is not None:
        chunks.append(png_chunk(b'PLTE', palette))
    if transparency is not None:
        chunks.append(png_chunk(b'tRNS', transparency))
    chunks.extend((png_chunk(b'IDAT', zlib.compress(b''.join(b'\0' + row for row in rows))),
                   png_chunk(b'IEND', b'')))
    path.write_bytes(b'\x89PNG\r\n\x1a\n' + b''.join(chunks))


def inside(poly, x, y):
    hit = False
    for i, (x1, y1) in enumerate(poly):
        x2, y2 = poly[(i+1) % len(poly)]
        if (y1 > y) != (y2 > y) and x < x1 + (y-y1)*(x2-x1)/(y2-y1):
            hit = not hit
    return hit


def sample(res, x, y):
    color = None
    for _, col, polys in sorted(res['layers'], key=lambda t: t[0]):
        if sum(inside(poly, x, y) for poly in polys) % 2:
            color = tuple(round(c) for c in col)
    return color


class VectorizeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.dir = pathlib.Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def test_grayscale_and_indexed_transparency(self):
        gray = self.dir / 'gray.png'
        make_png(gray, 3, 1, 0, 8, [bytes([0, 80, 255])])
        _, _, ch, pixels = v.read_png(gray)
        self.assertEqual(ch, 4)
        self.assertEqual(list(pixels), [0, 0, 0, 255, 80, 80, 80, 255, 255, 255, 255, 255])
        indexed = self.dir / 'indexed.png'
        make_png(indexed, 2, 1, 3, 1, [bytes([0b01000000])],
                 palette=bytes([0, 0, 0, 250, 20, 10]), transparency=bytes([0, 255]))
        _, _, _, pixels = v.read_png(indexed)
        self.assertEqual(list(pixels), [0, 0, 0, 0, 250, 20, 10, 255])

    def test_upsample_uses_pixel_centers_and_premultiplied_alpha(self):
        image = v.Img(2, 1, 4, bytearray([255, 0, 0, 255, 0, 0, 255, 0]))
        w, h, pixels = v.upsample(image, 0, 0, 2, 1, 4)
        self.assertEqual((w, h), (8, 4))
        self.assertEqual(tuple(pixels[4*3:4*3+3]), (255, 0, 0))
        self.assertGreater(pixels[4*3+3], 127)
        self.assertLess(pixels[4*4+3], 128)

    def test_area_is_true_geometric_area(self):
        self.assertEqual(v.loop_area([(0, 0), (2, 0), (2, 2), (0, 2)]), 4)

    def test_transparent_icon_colors_hole_and_small_parts(self):
        w = h = 24
        rgba = bytearray(w*h*4)
        for y in range(4, 20):
            for x in range(3, 21):
                i = (y*w+x)*4
                rgba[i:i+4] = bytes((210, 60, 30, 255))
        for y in range(9, 15):
            for x in range(9, 15):
                rgba[(y*w+x)*4:(y*w+x)*4+4] = bytes((0, 0, 255, 0))
        for y in range(6, 8):
            for x in range(6, 8):
                rgba[(y*w+x)*4:(y*w+x)*4+4] = bytes((245, 245, 245, 255))
        image = v.Img(w, h, 4, rgba)
        fg = bytearray(1 if rgba[i*4+3] else 0 for i in range(w*h))
        args = SimpleNamespace(mode='full', upscale=4, bg_dist=48, min_area=1,
                               eps=0.2, alpha_mode=True, keep_background=False)
        result = v.process_cell(image, fg, w, h, (0, 0, w, h), (0, 0, 0), 'test', args)
        self.assertEqual(sample(result, 4.5, 4.5), (210, 60, 30))
        self.assertEqual(sample(result, 6.5, 6.5), (245, 245, 245))
        self.assertIsNone(sample(result, 11.5, 11.5))
        mismatch = sum((sample(result, x+0.5, y+0.5) is not None) != bool(fg[y*w+x])
                       for y in range(h) for x in range(w))
        self.assertLessEqual(mismatch, 4)

    def test_nearby_distinct_colors_are_not_merged(self):
        w, h = 18, 8
        colors = [(200, 50, 50), (225, 50, 50), (30, 120, 220)]
        buf = bytearray()
        for y in range(h):
            for x in range(w):
                buf.extend((*colors[x // 6], 255))
        image = v.Img(w, h, 4, buf)
        fg = bytearray([1] * (w*h))
        args = SimpleNamespace(mode='full', upscale=4, bg_dist=48, min_area=1,
                               eps=0.2, alpha_mode=False, keep_background=True)
        result = v.process_cell(image, fg, w, h, (0, 0, w, h), (0, 0, 0), 'colors', args)
        self.assertEqual([sample(result, x, 4.5) for x in (2.5, 8.5, 14.5)], colors)

    def test_cli_transparent_icon_and_default_output_directory(self):
        source = self.dir / 'icon.png'
        rows = []
        for y in range(24):
            row = bytearray()
            for x in range(24):
                a = 255 if 5 <= x < 19 and 5 <= y < 19 else 0
                row.extend((255, 255, 255, a))
            rows.append(row)
        make_png(source, 24, 24, 6, 8, rows)
        target = self.dir / 'new-output-dir'
        p = subprocess.run([sys.executable, str(ROOT / 'tools' / 'vectorize.py'),
                            str(source), '-o', str(target)],
                           capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(p.returncode, 0, p.stderr)
        svg = target / 'shape_1.svg'
        self.assertTrue(svg.is_file(), p.stdout)
        self.assertIn('fill="#ffffff"', svg.read_text(encoding='utf-8'))

    def test_real_logo_keeps_foreground(self):
        target = self.dir / 'logo.svg'
        p = subprocess.run([sys.executable, str(ROOT / 'tools' / 'vectorize.py'),
                            str(ROOT / 'assets' / 'ui' / 'lg-logo.png'),
                            '-o', str(target), '--mode', 'full', '--min-area', '0.5', '--preview'],
                           capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertTrue(target.is_file(), p.stdout)
        self.assertIn('<path', target.read_text(encoding='utf-8'))
        _, _, _, preview = v.read_png(self.dir / 'logo_prev.png')
        self.assertGreater(len(set(tuple(preview[i:i+3]) for i in range(0, len(preview), 4))), 1)
        w, h, ch, pixels = v.read_png(ROOT / 'assets' / 'ui' / 'lg-logo.png')
        image = v.Img(w, h, ch, pixels)
        fg = bytearray(1 if pixels[i*4+3] else 0 for i in range(w*h))
        args = SimpleNamespace(mode='full', upscale=4, bg_dist=48, min_area=2,
                               eps=0.4, alpha_mode=True, keep_background=False)
        result = v.process_cell(image, fg, w, h, (0, 0, w, h), (0, 0, 0), 'logo', args)
        expected = [pixels[i*4+3] >= 128 for i in range(w*h)]
        actual = [sample(result, x+0.5, y+0.5) is not None for y in range(h) for x in range(w)]
        intersection = sum(a and b for a, b in zip(expected, actual))
        union = sum(a or b for a, b in zip(expected, actual))
        self.assertGreaterEqual(intersection / union, 0.9)


if __name__ == '__main__':
    unittest.main(verbosity=2)
