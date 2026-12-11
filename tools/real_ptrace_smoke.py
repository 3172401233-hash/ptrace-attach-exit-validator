#!/usr/bin/env python3
"""Optional real-kernel ptrace smoke probe for ptrace-attach-exit-validator.

The Node.js validator is the deterministic semantic authority; this stdlib-only
Python probe supplies direct Linux kernel evidence for the mechanics the model
relies on:

  * PTRACE_ATTACH is issued per thread (every /proc/<pid>/task/<tid>);
  * each attach surfaces a wait(2) stop carrying SIGSTOP (status 19);
  * a second ATTACH to an already-traced thread is rejected with EPERM;
  * PTRACE_DETACH while the tracees are stopped releases every thread and the
    target keeps running;
  * the whole sequence stays far below the 2000 ms recovery gate.

Only a child target spawned by this script is traced. The target runs in its
own process group and is always killed/reaped in a finally block. Exit code 2
means ptrace is unavailable in this environment (restricted container/Yama);
callers should treat that as "skipped", not as a validator failure.
"""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import signal
import subprocess
import sys
import time

libc = ctypes.CDLL("libc.so.6", use_errno=True)
libc.ptrace.restype = ctypes.c_long
libc.ptrace.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_void_p, ctypes.c_long]

PTRACE_ATTACH = 16
PTRACE_DETACH = 17
__WALL = 0x40000000

TARGET_CODE = r'''
import os, threading, time, json
stop = threading.Event()
def worker(index):
    ticks = 0
    while not stop.is_set():
        ticks += 1
        time.sleep(0.02 + (index % 3) * 0.007)
threads = [threading.Thread(target=worker, args=(i,), daemon=True) for i in range(3)]
for thread in threads:
    thread.start()
tids = sorted(int(name) for name in os.listdir(f"/proc/{os.getpid()}/task") if name.isdigit())
print(json.dumps({"pid": os.getpid(), "tids": tids}), flush=True)
try:
    while True:
        time.sleep(0.2)
finally:
    stop.set()
'''


def ptrace(request: int, tid: int) -> tuple[int, int]:
    ctypes.set_errno(0)
    result = libc.ptrace(request, tid, 0, 0)
    return result, ctypes.get_errno()


def run_probe(worker_threads: int = 3) -> dict:
    started = time.perf_counter()
    checks: list[dict] = []
    observations: dict = {}
    target = subprocess.Popen(
        [sys.executable, "-c", TARGET_CODE],
        stdout=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )

    def record(name: str, passed: bool, detail: str) -> None:
        checks.append({"name": name, "passed": bool(passed), "detail": detail})

    try:
        assert target.stdout is not None
        info = json.loads(target.stdout.readline().strip())
        tids = list(info["tids"])
        observations["targetPid"] = info["pid"]
        observations["tids"] = tids
        record("target_exposes_leader_and_worker_tids", len(tids) >= worker_threads + 1, f"tids={tids}")

        attached: list[int] = []
        for tid in tids:
            result, errno = ptrace(PTRACE_ATTACH, tid)
            if result != 0:
                if errno in (1, 3):
                    raise PermissionError(f"PTRACE_ATTACH {tid} failed errno={errno} ({os.strerror(errno)})")
                record(f"attach_tid_{tid}", False, f"ptrace failed errno={errno}")
                continue
            attached.append(tid)
        record("every_thread_attach_succeeded", len(attached) == len(tids), f"attached={len(attached)}/{len(tids)}")

        stopped: dict[int, dict] = {}
        deadline = time.monotonic() + 5.0
        while len(stopped) < len(attached) and time.monotonic() < deadline:
            wpid, status = os.waitpid(-1, __WALL)
            if wpid in attached:
                stopped[wpid] = {
                    "stopped": os.WIFSTOPPED(status),
                    "stopSignal": os.WSTOPSIG(status) if os.WIFSTOPPED(status) else None,
                }
        observations["attachStops"] = stopped
        record(
            "each_attach_reports_sigstop",
            len(stopped) == len(attached)
            and all(item["stopped"] and item["stopSignal"] == signal.SIGSTOP for item in stopped.values()),
            json.dumps(stopped),
        )

        if attached:
            leader = attached[0]
            result, errno = ptrace(PTRACE_ATTACH, leader)
            duplicate = {"tid": leader, "ret": result, "errno": errno, "error": os.strerror(errno) if errno else None}
            observations["duplicateAttach"] = duplicate
            record("duplicate_attach_rejected_by_kernel", result != 0 and errno == 1, json.dumps(duplicate))

        detached = 0
        detach_errors: list[str] = []
        for tid in attached:
            result, errno = ptrace(PTRACE_DETACH, tid)
            if result == 0:
                detached += 1
            else:
                detach_errors.append(f"DETACH {tid} errno={errno}")
        record("all_threads_detached_while_stopped", detached == len(attached),
               f"detached={detached}/{len(attached)} errors={detach_errors}")

        time.sleep(0.2)
        alive = os.path.exists(f"/proc/{target.pid}")
        record("target_continues_after_detach", alive, f"/proc/{target.pid} exists={alive}")

        elapsed_ms = (time.perf_counter() - started) * 1000
        observations["sequenceMs"] = round(elapsed_ms, 3)
        record("real_attach_stop_duplicate_detach_under_2000ms", elapsed_ms <= 2000, f"{elapsed_ms:.3f}ms")
        record("no_detach_errors", not detach_errors, "; ".join(detach_errors) or "clean")

        return {
            "tool": "ptrace-attach-exit-validator/real-ptrace-smoke",
            "ok": all(item["passed"] for item in checks),
            "checks": checks,
            "observations": observations,
        }
    finally:
        try:
            os.killpg(os.getpgid(target.pid), signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        try:
            target.wait(timeout=5)
        except subprocess.TimeoutExpired:
            target.kill()
            target.wait()


def main() -> int:
    parser = argparse.ArgumentParser(description="Real Linux ptrace smoke probe")
    parser.add_argument("--workers", type=int, default=3)
    parser.add_argument("--output", default=None, help="write JSON report to this path")
    args = parser.parse_args()

    try:
        report = run_probe(worker_threads=args.workers)
    except PermissionError as exc:
        report = {"ok": False, "skipped": True, "reason": str(exc)}
        print(json.dumps(report, indent=2, ensure_ascii=False))
        return 2
    except Exception as exc:  # noqa: BLE001 - report any probe failure as JSON
        report = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}

    text = json.dumps(report, indent=2, ensure_ascii=False)
    if args.output:
        with open(args.output, "w", encoding="utf-8") as handle:
            handle.write(text + "\n")
        print(f"Wrote {args.output}")
    print(text)
    return 0 if report.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
