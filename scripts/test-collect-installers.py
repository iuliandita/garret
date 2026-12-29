#!/usr/bin/env python3
"""Installer collection rejects absent and ambiguous outputs."""
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

class CollectionTests(unittest.TestCase):
    def test_windows_architecture_names(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source, destination = root / 'bundle', root / 'out'
            source.mkdir()
            destination.mkdir()
            (source / 'garret_0.0.7_arm64-setup.exe').write_bytes(b'installer')
            for platform, architecture in (('windows', 'x86_64'), ('windows-arm64', 'arm64')):
                with self.subTest(platform=platform):
                    subprocess.run([sys.executable, str(Path(__file__).with_name('collect-installers.py')), platform, str(source), str(destination)], check=True)
                    self.assertEqual((destination / f'garret-windows-{architecture}-setup.exe').read_bytes(), b'installer')

    def test_linux_counts_only_top_level_appimages(self):
        for count in (0, 1, 2):
            with self.subTest(count=count), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                source, destination = root / 'bundle', root / 'out'
                appimage = source / 'appimage'
                tools = appimage / 'tools'
                tools.mkdir(parents=True)
                destination.mkdir()
                for extension in ('deb', 'rpm'):
                    bundle = source / extension
                    bundle.mkdir()
                    (bundle / f'garret.{extension}').write_bytes(extension.encode())
                (tools / 'linuxdeploy-x86_64.AppImage').write_bytes(b'tool')
                (tools / 'linuxdeploy-plugin-appimage.AppImage').write_bytes(b'plugin')
                for index in range(count):
                    (appimage / f'garret-{index}.AppImage').write_bytes(b'installer')

                result = subprocess.run([sys.executable, str(Path(__file__).with_name('collect-installers.py')), 'linux', str(source), str(destination)], capture_output=True, text=True)
                staged = destination / 'garret-linux-x86_64.AppImage'
                if count == 1:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(staged.read_bytes(), b'installer')
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(f'Expected one fresh AppImage installer, found {count}', result.stderr)
                    self.assertFalse(staged.exists())

    def test_requires_exactly_one_installer(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for count in (0, 2):
                with self.subTest(count=count):
                    for index in range(count):
                        (root / f'{index}.dmg').touch()
                    result = subprocess.run([sys.executable, str(Path(__file__).with_name('collect-installers.py')), 'macos-arm64', str(root), str(root)], capture_output=True, text=True)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(f'Expected one fresh dmg installer, found {count}', result.stderr)

if __name__ == '__main__':
    unittest.main()
