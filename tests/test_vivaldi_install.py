"""Vivaldi flags regression checks; no browser or GPU required."""

import unittest

from scripts.install_vivaldi import updated_flags


class VivaldiFlags(unittest.TestCase):
    def test_preserves_unrelated_options_and_merges_features(self):
        original = "# keep\n--enable-features=ExistingFeature\n--custom-flag\n"
        output = updated_flags(original)
        self.assertIn("# keep\n", output)
        self.assertIn("--custom-flag\n", output)
        self.assertIn(
            "--enable-features=ExistingFeature,AcceleratedVideoDecodeLinuxGL,VaapiOnNvidiaGPUs",
            output,
        )
        self.assertIn("--ignore-gpu-blocklist\n", output)
        self.assertNotIn("--load-extension", output)
        self.assertEqual(output, updated_flags(output))

    def test_creates_each_verified_flag_once(self):
        output = updated_flags("")
        for flag in [
            "--ignore-gpu-blocklist",
            "--use-gl=angle",
            "--use-angle=gl",
        ]:
            self.assertEqual(output.count(flag + "\n"), 1, flag)
        self.assertEqual(
            output.count(
                "--enable-features=AcceleratedVideoDecodeLinuxGL,VaapiOnNvidiaGPUs"
            ),
            1,
        )


if __name__ == "__main__":
    unittest.main()
