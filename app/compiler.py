"""C compiler invocation (gcc), stderr parsing, and test case execution (§4.1.3)."""
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional

from app.analysis import analyze_code, map_error_label
from app.config import CASE_TIMEOUT_S, CLOUD_MODE, COMPILE_TIMEOUT_S

_CLOUD_FORBIDDEN_RE = re.compile(
    r"\b(system|popen|pclose|execv|execl|execve|execvp|fork|vfork|clone|kill|socket|connect|bind|listen|dlopen)\s*\("
    r"|#\s*include\s*<\s*(?:unistd|sys/socket|netinet/in|arpa/inet|fcntl|dlfcn|windows)\.h\s*>"
)


def _make_linux_preexec():
    """Apply strict POSIX resource limits (CPU, RAM, file size, FDs) to compiled C binaries."""
    if os.name != "posix":
        return None
    try:
        import resource
    except Exception:
        return None

    def _limit():
        try:
            resource.setrlimit(resource.RLIMIT_CPU, (CASE_TIMEOUT_S + 1, CASE_TIMEOUT_S + 1))
            resource.setrlimit(resource.RLIMIT_AS, (128 * 1024 * 1024, 128 * 1024 * 1024))
            resource.setrlimit(resource.RLIMIT_FSIZE, (1024 * 1024, 1024 * 1024))
            resource.setrlimit(resource.RLIMIT_NOFILE, (32, 32))
        except Exception:
            pass

    return _limit

_GCC_DIAG_RE = re.compile(
    r"main\.c:(\d+):(?:\d+:)?\s+(fatal error|error|warning):\s+(.*)"
)
_LINKER_ERR_RE = re.compile(r"(undefined reference to .*|multiple definition of .*|ld returned \d+ exit status)")


_GCC_CACHE: Optional[Dict[str, Any]] = None


def detect_gcc() -> Dict[str, Any]:
    """Detect whether gcc is available in PATH and retrieve its version (cached per PATH)."""
    global _GCC_CACHE
    gcc_path = shutil.which("gcc")
    if not gcc_path:
        return {"available": False, "path": None, "version": None}
    if _GCC_CACHE is not None and _GCC_CACHE.get("path") == gcc_path:
        return dict(_GCC_CACHE)
    try:
        proc = subprocess.run(
            [gcc_path, "--version"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=5,
        )
        first_line = (proc.stdout or proc.stderr or "").splitlines()
        version = first_line[0].strip() if first_line else "unknown"
        _GCC_CACHE = {"available": True, "path": gcc_path, "version": version}
        return dict(_GCC_CACHE)
    except Exception:
        return {"available": False, "path": gcc_path, "version": None}


def _normalize_output(text: str) -> str:
    """Normalize line endings and trailing whitespace for test comparison."""
    lines = (text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")
    lines = [ln.rstrip() for ln in lines]
    while lines and lines[-1] == "":
        lines.pop()
    return "\n".join(lines)


def _is_segfault(returncode: int) -> bool:
    """Detect Windows/POSIX segmentation fault / access violation exit codes."""
    return returncode in (
        -11,
        139,
        -1073741819,   # 0xC0000005 signed
        3221225477,    # 0xC0000005 unsigned
        -1073741571,   # stack overflow
        3221225725,
    )


def parse_gcc_stderr(stderr_text: str) -> Dict[str, List[Dict[str, Any]]]:
    """Parse gcc stderr into structured errors and warnings with mapped labels."""
    errors: List[Dict[str, Any]] = []
    warnings: List[Dict[str, Any]] = []

    for raw_line in (stderr_text or "").splitlines():
        m = _GCC_DIAG_RE.search(raw_line)
        if m:
            line_no = int(m.group(1))
            severity = m.group(2)
            message = m.group(3).strip()
            item = {
                "line": line_no,
                "severity": "error" if "error" in severity else "warning",
                "label": map_error_label(message),
                "message": message,
            }
            if item["severity"] == "error":
                errors.append(item)
            else:
                warnings.append(item)
            continue

        lm = _LINKER_ERR_RE.search(raw_line)
        if lm:
            msg = lm.group(1).strip()
            errors.append(
                {
                    "line": 1,
                    "severity": "error",
                    "label": map_error_label(msg),
                    "message": msg,
                }
            )

    return {"errors": errors, "warnings": warnings}


def compile_and_run(
    code: str,
    testcases: List[Dict[str, Any]],
    gcc_executable: Optional[str] = None,
) -> Dict[str, Any]:
    """Compile C11 code via gcc and run all test cases in an isolated temp dir."""
    static_stats = analyze_code(code)
    if CLOUD_MODE:
        m_forbid = _CLOUD_FORBIDDEN_RE.search(code or "")
        if m_forbid:
            return {
                "gcc_available": True,
                "compile_ok": False,
                "compile_timeout": False,
                "errors": [
                    {
                        "line": 1,
                        "severity": "error",
                        "label": "运行期错误",
                        "message": f"云端评测沙盒禁止使用系统调用或受限头文件：{m_forbid.group(0).strip()}",
                    }
                ],
                "warnings": [],
                "error_count": 1,
                "error_types": ["运行期错误"],
                "pass_cases": 0,
                "total_cases": len(testcases),
                "pass_rate": 0.0,
                "case_results": [],
                "static_stats": static_stats,
            }

    gcc_path = gcc_executable or shutil.which("gcc")
    if not gcc_path:
        return {
            "gcc_available": False,
            "compile_ok": False,
            "compile_timeout": False,
            "errors": [
                {
                    "line": 1,
                    "severity": "error",
                    "label": "头文件与链接",
                    "message": "当前环境未检测到 gcc 编译器，请使用手动补录功能记录作答",
                }
            ],
            "warnings": [],
            "error_count": 1,
            "error_types": ["头文件与链接"],
            "pass_cases": 0,
            "total_cases": len(testcases),
            "pass_rate": 0.0,
            "case_results": [],
            "static_stats": static_stats,
        }

    tmp_dir = tempfile.mkdtemp(prefix="codetrail_")
    try:
        tmp_path = Path(tmp_dir)
        src_path = tmp_path / "main.c"
        exe_name = "main.exe" if os.name == "nt" else "main"
        exe_path = tmp_path / exe_name

        # Always UTF-8 without BOM (§4.1.3)
        src_path.write_text(code, encoding="utf-8")

        env = os.environ.copy()
        env["LC_ALL"] = "C"
        env["LANG"] = "C"

        try:
            comp = subprocess.run(
                [gcc_path, "-std=c11", "-Wall", "-o", str(exe_path), str(src_path)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=COMPILE_TIMEOUT_S,
                env=env,
            )
        except subprocess.TimeoutExpired:
            return {
                "gcc_available": True,
                "compile_ok": False,
                "compile_timeout": True,
                "errors": [
                    {
                        "line": 1,
                        "severity": "error",
                        "label": "运行期错误",
                        "message": f"编译超时（超过 {COMPILE_TIMEOUT_S} 秒）",
                    }
                ],
                "warnings": [],
                "error_count": 1,
                "error_types": ["运行期错误"],
                "pass_cases": 0,
                "total_cases": len(testcases),
                "pass_rate": 0.0,
                "case_results": [],
                "static_stats": static_stats,
            }

        parsed = parse_gcc_stderr(comp.stderr)
        errors = parsed["errors"]
        warnings = parsed["warnings"]

        if comp.returncode != 0 or not exe_path.exists():
            if not errors:
                # Fallback if gcc emitted an unrecognized error format
                fallback_msg = (comp.stderr or "编译失败").strip().splitlines()
                msg = fallback_msg[0] if fallback_msg else "编译失败"
                errors.append(
                    {
                        "line": 1,
                        "severity": "error",
                        "label": map_error_label(msg),
                        "message": msg,
                    }
                )
            error_types = [e["label"] for e in errors]
            return {
                "gcc_available": True,
                "compile_ok": False,
                "compile_timeout": False,
                "errors": errors,
                "warnings": warnings,
                "error_count": len(errors),
                "error_types": error_types,
                "pass_cases": 0,
                "total_cases": len(testcases),
                "pass_rate": 0.0,
                "case_results": [],
                "static_stats": static_stats,
            }

        # Compile succeeded; run test cases
        case_results: List[Dict[str, Any]] = []
        pass_cases = 0
        runtime_error_types: List[str] = []

        # Include severe type-mismatch warnings if any existed on older gcc
        for w in warnings:
            if w["label"] == "类型不匹配":
                runtime_error_types.append(w["label"])

        for idx, tc in enumerate(testcases, start=1):
            tc_input = tc.get("input", "")
            expected = tc.get("expected", "")
            try:
                run_proc = subprocess.run(
                    [str(exe_path)],
                    input=tc_input,
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=CASE_TIMEOUT_S,
                    preexec_fn=_make_linux_preexec(),
                )
                if run_proc.returncode != 0:
                    label = "指针与内存" if _is_segfault(run_proc.returncode) else "运行期错误"
                    runtime_error_types.append(label)
                    case_results.append(
                        {
                            "seq": tc.get("seq", idx),
                            "input": tc_input,
                            "expected": expected,
                            "actual": f"程序异常退出（返回码 {run_proc.returncode}）",
                            "passed": False,
                            "status": "runtime_error",
                            "label": label,
                        }
                    )
                else:
                    actual_norm = _normalize_output(run_proc.stdout)
                    expected_norm = _normalize_output(expected)
                    ok = actual_norm == expected_norm
                    if ok:
                        pass_cases += 1
                        case_results.append(
                            {
                                "seq": tc.get("seq", idx),
                                "input": tc_input,
                                "expected": expected,
                                "actual": run_proc.stdout.strip(),
                                "passed": True,
                                "status": "passed",
                                "label": None,
                            }
                        )
                    else:
                        runtime_error_types.append("逻辑错误")
                        case_results.append(
                            {
                                "seq": tc.get("seq", idx),
                                "input": tc_input,
                                "expected": expected,
                                "actual": run_proc.stdout.strip(),
                                "passed": False,
                                "status": "wrong_answer",
                                "label": "逻辑错误",
                            }
                        )
            except subprocess.TimeoutExpired:
                runtime_error_types.append("运行期错误")
                case_results.append(
                    {
                        "seq": tc.get("seq", idx),
                        "input": tc_input,
                        "expected": expected,
                        "actual": f"运行超时（超过 {CASE_TIMEOUT_S} 秒）",
                        "passed": False,
                        "status": "timeout",
                        "label": "运行期错误",
                    }
                )

        total_cases = len(testcases)
        pass_rate = (pass_cases / total_cases) if total_cases > 0 else 1.0
        pass_rate = max(0.0, min(1.0, round(pass_rate, 4)))

        return {
            "gcc_available": True,
            "compile_ok": True,
            "compile_timeout": False,
            "errors": [],
            "warnings": warnings,
            "error_count": len(runtime_error_types),
            "error_types": runtime_error_types,
            "pass_cases": pass_cases,
            "total_cases": total_cases,
            "pass_rate": pass_rate,
            "case_results": case_results,
            "static_stats": static_stats,
        }
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
