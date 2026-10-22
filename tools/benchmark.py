#!/usr/bin/env python3
"""Compare bounded workloads using retired instructions, child CPU time and RSS."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import random
import shutil
import signal
import statistics
import subprocess
import tempfile
import time
from datetime import datetime, timezone

ROOT = Path(__file__).resolve().parent.parent
CLI_CASES = {
    'cli-version': ['-V'], 'cli-help': ['--help'],
    'web-help': ['web', '--help'], 'headless-help': ['headless', '--help'],
    'web-config': ['--profile', 'web', '--dump-config'],
    'headless-config': ['--profile', 'headless', '--dump-config'],
}
RUNTIME_CASES = ['json', 'gzip', 'sqlite', 'message-ports', 'intl', 'typescript']


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def build_measure():
    output = ROOT / 'tools/runtime/.build/benchmark-measure'
    output.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run([str(ROOT / 'tools/zigcc'), '-target', 'x86_64-linux-musl', '-std=c11', '-O2',
                    str(ROOT / 'benchmarks/measure.c'), '-o', str(output)], check=True)


def distribution_digest():
    value = hashlib.sha256()
    for path in sorted((ROOT / 'dist').rglob('*')):
        if path.is_file():
            value.update(str(path.relative_to(ROOT / 'dist')).encode() + b'\0')
            with path.open('rb') as stream:
                while chunk := stream.read(1024 * 1024):
                    value.update(chunk)
            value.update(b'\0')
    return value.hexdigest()


def instruction_count(text):
    for line in text.splitlines():
        fields = line.split(';')
        if len(fields) >= 5 and fields[2] == 'instructions:u':
            if not fields[0].strip().isdigit():
                raise RuntimeError('Instruction counter is unavailable')
            if float(fields[4]) < 99:
                raise RuntimeError('Instruction counter was multiplexed; rerun with counters available')
            return int(fields[0])
    raise RuntimeError('perf did not report userspace retired instructions')


def run(command, env, directory, counter=False, timeout=60):
    counter_file = directory / 'perf.txt'
    metrics = directory / 'usage.json'
    args = ['perf', 'stat', '--no-big-num', '-x', ';', '-e', 'instructions:u', '-o', str(counter_file), '--', *command] if counter else [str(ROOT / 'tools/runtime/.build/benchmark-measure'), str(metrics), *command]
    with (directory / 'stdout').open('wb') as out, (directory / 'stderr').open('wb') as err:
        child = subprocess.Popen(args, cwd=directory, env=env, stdout=out, stderr=err, start_new_session=True)
        try:
            deadline = time.monotonic() + timeout
            while True:
                pid, status, _usage = os.wait4(child.pid, os.WNOHANG)
                if pid:
                    child.returncode = os.waitstatus_to_exitcode(status)
                    break
                if time.monotonic() >= deadline:
                    raise TimeoutError(f'Benchmark exceeded {timeout}s')
                time.sleep(0.01)
        finally:
            if child.returncode is None:
                if counter:
                    os.killpg(child.pid, signal.SIGKILL)
                else:
                    # The helper kills and reaps its actual workload before returning.
                    child.send_signal(signal.SIGTERM)
                child.wait()
    if child.returncode != 0:
        # Keep application diagnostics out of published benchmark output.
        with tempfile.NamedTemporaryFile(prefix='dsh-benchmark-failure-', suffix='.log', delete=False) as log:
            log.write((directory / 'stderr').read_bytes())
        raise RuntimeError(f'Benchmark exited {child.returncode}; inspect {log.name}')
    output = (directory / 'stdout').read_bytes()
    return output, ({'instructions': instruction_count(counter_file.read_text())} if counter else json.loads(metrics.read_text()))


def summarize(samples):
    result = {}
    for metric in samples[0]:
        values = [sample[metric] for sample in samples]
        quartiles = statistics.quantiles(values, n=4)
        result[metric] = {'median': statistics.median(values), 'q1': quartiles[0], 'q3': quartiles[2], 'min': min(values), 'max': max(values)}
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--runs', type=int, default=9)
    parser.add_argument('--warmups', type=int, default=2)
    parser.add_argument('--output', type=Path, default=ROOT / 'benchmarks/results/latest.json')
    options = parser.parse_args()
    if options.runs < 3 or options.warmups < 0:
        parser.error('Use at least three measured runs and nonnegative warmups')
    if not shutil.which('perf') or not hasattr(os, 'wait4'):
        parser.error('Linux perf and wait4 are required')
    local_node = ROOT / 'tools/.toolchain/node/bin/node'
    node = str(local_node if local_node.exists() else Path(shutil.which('node') or 'node'))
    binary = ROOT / 'dist/dsh'
    entry = ROOT / 'dist/node_modules/@deepseek-ai/dsh/lib/bin.js'
    workload = ROOT / 'benchmarks/workload.mjs'
    build_measure()
    paths = [binary, entry, workload, Path(__file__).resolve(), ROOT / 'benchmarks/measure.c', ROOT / 'tools/runtime/.build/benchmark-measure']
    before = {str(path.relative_to(ROOT)): digest(path) for path in paths}
    distribution_before = distribution_digest()
    version = subprocess.check_output([node, '--version'], text=True).strip()
    report = {
        'date': datetime.now(timezone.utc).isoformat(), 'platform': os.uname().sysname,
        'architecture': os.uname().machine, 'kernel': os.uname().release, 'nodeVersion': version,
        'nodeSha256': digest(Path(node).resolve()),
        'cpuModel': next((line.split(':', 1)[1].strip() for line in Path('/proc/cpuinfo').read_text().splitlines() if line.startswith('model name')), 'unknown'),
        'perfVersion': subprocess.check_output(['perf', '--version'], text=True).strip(),
        'zigVersion': subprocess.check_output(['zig', 'version'], text=True).strip(),
        'harnessVersion': json.loads((ROOT / 'dist/node_modules/@deepseek-ai/dsh/package.json').read_text())['version'],
        'harnessCommit': subprocess.check_output(['git', '-C', str(ROOT / 'deepseek-harness'), 'rev-parse', 'HEAD'], text=True).strip(),
        'harnessWorktreeDirty': bool(subprocess.check_output(['git', '-C', str(ROOT / 'deepseek-harness'), 'status', '--porcelain', '--untracked-files=no'], text=True)),
        'hashes': before, 'distributionSha256': distribution_before,
        'runsPerRuntime': options.runs, 'warmupsPerRuntime': options.warmups,
        'method': 'Randomized interleaved fresh processes; identical stdout required. Retired userspace instructions collected separately with perf inheritance across threads/children. CPU time and peak RSS collected without perf using wait4 from a small C launcher, excluding the Python parent memory footprint. Warm filesystem cache; isolated home; same installed production dependency tree. No wall-time ranking.',
        'limitations': 'Instruction counts measure CPU work, not latency. JIT/GC paths vary. CPU time and RSS can vary with CPU frequency, cache state, memory pressure and kernel behavior. Fixed local workloads do not establish live-provider throughput or complete compatibility.',
        'benchmarks': [],
    }
    randomizer = random.Random(20261022)
    with tempfile.TemporaryDirectory(prefix='dsh-benchmark-') as temporary:
        directory = Path(temporary)
        env = {
            'PATH': str(Path(node).resolve().parent) + ':' + os.environ.get('PATH', '/usr/bin:/bin'),
            'HOME': temporary, 'USERPROFILE': temporary, 'TMPDIR': temporary,
            'DSH_HOME': str(directory / 'home'), 'DSH_INSTALL': str(ROOT / 'dist'),
            'LANG': 'C.UTF-8', 'LC_ALL': 'C', 'TZ': 'UTC', 'NO_COLOR': '1',
            'DO_NOT_TRACK': '1', 'OTEL_SDK_DISABLED': 'true',
            'HTTP_PROXY': '', 'HTTPS_PROXY': '', 'ALL_PROXY': '', 'NO_PROXY': '*',
        }
        for name in [*CLI_CASES, *RUNTIME_CASES]:
            commands = ({'node': [node, str(entry), *CLI_CASES[name]], 'static': [str(binary), *CLI_CASES[name]]} if name in CLI_CASES else {
                'node': [node, str(workload), name], 'static': [str(binary), str(workload), name],
            })
            reference = None
            samples = {runtime: [] for runtime in commands}
            for iteration in range(-options.warmups, options.runs):
                order = list(commands)
                randomizer.shuffle(order)
                for runtime in order:
                    output, metrics = run(commands[runtime], env, directory)
                    if reference is None:
                        reference = output
                    if output != reference:
                        raise RuntimeError(f'{name}: {runtime} output differs from the reference')
                    if iteration >= 0:
                        output, instructions = run(commands[runtime], env, directory, counter=True)
                        if output != reference:
                            raise RuntimeError(f'{name}: profiled {runtime} output differs')
                        samples[runtime].append({**metrics, **instructions})
            summary = {runtime: summarize(values) for runtime, values in samples.items()}
            row = {'name': name, 'category': 'harness-cli' if name in CLI_CASES else 'runtime', 'stdoutSha256': hashlib.sha256(reference).hexdigest(), 'samples': samples, 'summary': summary,
                   'staticOverNode': {metric: summary['static'][metric]['median'] / summary['node'][metric]['median'] for metric in summary['node']}}
            report['benchmarks'].append(row)
            print(f'{name}: static/node instructions {row["staticOverNode"]["instructions"]:.2f}x, CPU {row["staticOverNode"]["cpuMs"]:.2f}x', flush=True)
    if before != {str(path.relative_to(ROOT)): digest(path) for path in paths} or distribution_before != distribution_digest():
        raise RuntimeError('Benchmark inputs changed during measurement')
    options.output.parent.mkdir(parents=True, exist_ok=True)
    options.output.write_text(json.dumps(report, indent=2) + '\n')


if __name__ == '__main__':
    main()
