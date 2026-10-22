import importlib.util
import os
from pathlib import Path
import sys
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('benchmark', Path(__file__).with_name('benchmark.py'))
benchmark = importlib.util.module_from_spec(spec)
spec.loader.exec_module(benchmark)


class BenchmarkTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        benchmark.build_measure()

    def test_parent_memory_does_not_become_the_workload_peak(self):
        memory = bytearray(150 * 1024 * 1024)
        with tempfile.TemporaryDirectory() as name:
            _, usage = benchmark.run(['/usr/bin/true'], dict(os.environ), Path(name))
            self.assertLess(usage['peakRssKiB'], 50 * 1024)
        self.assertEqual(len(memory), 150 * 1024 * 1024)

    def test_distribution_fingerprint_detects_content_and_path_changes(self):
        original = benchmark.ROOT
        try:
            with tempfile.TemporaryDirectory() as name:
                benchmark.ROOT = Path(name)
                directory = benchmark.ROOT / 'dist'
                directory.mkdir()
                file = directory / 'dependency.js'
                file.write_text('first')
                first = benchmark.distribution_digest()
                file.write_text('second')
                second = benchmark.distribution_digest()
                self.assertNotEqual(first, second)
                file.rename(directory / 'renamed.js')
                self.assertNotEqual(second, benchmark.distribution_digest())
        finally:
            benchmark.ROOT = original

    def test_counter_requires_a_real_unmultiplexed_count(self):
        self.assertEqual(benchmark.instruction_count('123456;;instructions:u;500;100.00;;\n'), 123456)
        for text in ['<not counted>;;instructions:u;0;0.00;;', '12;;instructions:u;500;50.00;;', '']:
            with self.assertRaises(RuntimeError):
                benchmark.instruction_count(text)

    def test_real_child_usage_and_timeout_reaping(self):
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name)
            stdout, usage = benchmark.run([sys.executable, '-c', 'print("owned child")'], dict(os.environ), directory)
            self.assertEqual(stdout, b'owned child\n')
            self.assertGreater(usage['cpuMs'], 0)
            self.assertGreater(usage['peakRssKiB'], 0)
            with self.assertRaises(TimeoutError):
                benchmark.run([sys.executable, '-c', 'import os,time;print(os.getpid(),flush=True);time.sleep(60)'], dict(os.environ), directory, timeout=0.2)
            pid = int((directory / 'stdout').read_text())
            self.assertFalse(Path(f'/proc/{pid}').exists())


if __name__ == '__main__':
    unittest.main()
