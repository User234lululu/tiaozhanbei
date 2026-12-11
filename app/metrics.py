"""Metrics, 6-axis capability radar, quadrant/marginal analytics, trajectory & snapshots (§4.3–§5)."""
import json
import math
import sqlite3
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from statistics import median
from typing import Any, Dict, List, Optional, Tuple

from app.analysis import analyze_code
from app.config import (
    ALL_COURSES_ID,
    BLACKHOLE_PASS_MAX,
    BLACKHOLE_TIME_RATIO,
    DEFAULT_COURSE_ID,
    ERROR_LABELS,
    KP_PREREQUISITES,
    MARGINAL_THRESHOLD,
    PIT_MIN_SAMPLES_KP,
    PIT_MIN_SESSIONS,
    PREREQ_MASTERY_THRESHOLD,
    RADAR_AXES,
    SUPPORTED_KNOWLEDGE_POINTS,
)
from app.courses import get_course_context

TZ_CN = timezone(timedelta(hours=8))


def now_iso() -> str:
    return datetime.now(TZ_CN).isoformat(timespec="seconds")


def parse_ts(ts: Optional[str]) -> Optional[datetime]:
    if not ts:
        return None
    try:
        dt = datetime.fromisoformat(ts.replace("Z", "+08:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=TZ_CN)
        return dt
    except Exception:
        return None


def clamp(val: float, lo: float = 0.0, hi: float = 1.0) -> float:
    return max(lo, min(hi, val))


def _pop_std(values: List[float]) -> float:
    if len(values) < 2:
        return 0.5
    mean_v = sum(values) / len(values)
    var = sum((v - mean_v) ** 2 for v in values) / len(values)
    return math.sqrt(var)


def load_enriched_sessions(
    conn: sqlite3.Connection,
    course_id: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """Load non-abandoned sessions joined with question info and code_versions, optionally filtered by course."""
    params: List[Any] = []
    course_clause = ""
    if course_id and course_id != ALL_COURSES_ID:
        course_clause = "AND COALESCE(q.course_id, 'data_structures') = ?"
        params.append(course_id)

    rows = conn.execute(
        f"""
        SELECT s.*, q.title AS question_title, q.knowledge_point, q.difficulty, q.time_limit_min,
               COALESCE(q.course_id, 'data_structures') AS course_id
        FROM session s
        LEFT JOIN question q ON q.id = s.question_id
        WHERE COALESCE(s.abandoned, 0) = 0 {course_clause}
        ORDER BY s.start_ts ASC, s.id ASC
        """,
        params,
    ).fetchall()

    cv_rows = conn.execute(
        """
        SELECT * FROM code_version ORDER BY session_id ASC, seq ASC, id ASC
        """
    ).fetchall()
    cv_by_session: Dict[int, List[Dict[str, Any]]] = defaultdict(list)
    for cv in cv_rows:
        d = dict(cv)
        try:
            d["error_types_list"] = json.loads(d["error_types"] or "[]")
        except Exception:
            d["error_types_list"] = []
        cv_by_session[d["session_id"]].append(d)

    sessions: List[Dict[str, Any]] = []
    for r in rows:
        d = dict(r)
        d["best_pass_rate"] = clamp(float(d["best_pass_rate"] or 0.0), 0.0, 1.0)
        d["difficulty"] = int(d["difficulty"] or 3)
        d["knowledge_point"] = d["knowledge_point"] or "顺序表"
        d["question_title"] = d["question_title"] or f"题目 #{d['question_id']}"
        d["duration_s"] = int(d["duration_s"] or 0)
        d["submit_count"] = int(d["submit_count"] or 0)
        d["total_errors"] = int(d["total_errors"] or 0)
        d["dwr"] = round(d["best_pass_rate"] * (d["difficulty"] / 5.0), 4)
        d["code_versions"] = cv_by_session.get(d["id"], [])
        d["dt"] = parse_ts(d["start_ts"])
        sessions.append(d)
    return sessions


def compute_raw_metrics(sessions: List[Dict[str, Any]]) -> Dict[str, Optional[float]]:
    """Compute all 11 raw metrics defined in §5.1 with strict boundary guards (§5.2)."""
    n = len(sessions)
    if n == 0:
        return {
            "FCCR": None, "AEC": None, "DI": None, "FT": None,
            "DWR": None, "CR": None, "NR": None, "AFL": None,
            "CC": None, "ST": None, "LS": None,
        }

    # FCCR: first submit compiled ok / total sessions
    first_compile_ok = 0
    for s in sessions:
        cvs = s["code_versions"]
        if cvs:
            if cvs[0].get("compile_ok") == 1:
                first_compile_ok += 1
        else:
            if s["total_errors"] == 0 and s["submit_count"] > 0:
                first_compile_ok += 1
    fccr = first_compile_ok / n

    # AEC: total compile errors / compile attempts
    compile_errors = 0
    compile_attempts = 0
    for s in sessions:
        cvs = s["code_versions"]
        if cvs:
            compile_attempts += len(cvs)
            for cv in cvs:
                if cv.get("compile_ok") == 0:
                    compile_errors += int(cv.get("error_count") or 0)
        elif s["submit_count"] > 0:
            compile_attempts += s["submit_count"]
            compile_errors += s["total_errors"]
    aec = (compile_errors / compile_attempts) if compile_attempts > 0 else None

    # DI & FT: passed sessions (best_pass_rate >= 1.0)
    passed_sessions = [s for s in sessions if s["best_pass_rate"] >= 0.9999 and s["submit_count"] > 0]
    di = (
        sum(s["submit_count"] for s in passed_sessions) / len(passed_sessions)
        if passed_sessions
        else None
    )

    ft_values: List[float] = []
    for s in passed_sessions:
        if s["duration_s"] <= 0:
            continue
        cvs = s["code_versions"]
        if cvs:
            first_err_ts = None
            for cv in cvs:
                if cv.get("compile_ok") == 0 or (cv.get("error_count") or 0) > 0:
                    first_err_ts = parse_ts(cv.get("ts"))
                    break
            end_dt = parse_ts(s.get("end_ts")) or parse_ts(cvs[-1].get("ts"))
            if first_err_ts and end_dt:
                diff_min = max(0.0, (end_dt - first_err_ts).total_seconds() / 60.0)
                ft_values.append(diff_min)
            else:
                # Passed cleanly with zero errors -> 0 repair time
                ft_values.append(0.0)
        else:
            if s["total_errors"] == 0:
                ft_values.append(0.0)
            else:
                ft_values.append((s["duration_s"] / 60.0) * 0.5)
    ft = (sum(ft_values) / len(ft_values)) if ft_values else None

    # DWR: difficulty-weighted pass rate
    dwr = sum(s["dwr"] for s in sessions) / n

    # Static analysis metrics over latest code version per session
    cr_list: List[float] = []
    nr_list: List[float] = []
    afl_list: List[float] = []
    cc_list: List[float] = []

    for s in sessions:
        cvs = s["code_versions"]
        if not cvs:
            continue
        latest = cvs[-1]
        content = latest.get("content") or ""
        if content.strip():
            st = analyze_code(content)
            if st["lines"] > 0:
                cr_list.append(st["comment_ratio"])
                nr_list.append(st["naming_ratio"])
                afl_list.append(st["avg_func_len"])
                cc_list.append(st["avg_cc"])
        elif (latest.get("lines") or 0) > 0:
            lines = float(latest["lines"])
            clines = float(latest.get("comment_lines") or 0)
            cr_list.append(clines / lines)

    cr = (sum(cr_list) / len(cr_list)) if cr_list else None
    nr = (sum(nr_list) / len(nr_list)) if nr_list else None
    afl = (sum(afl_list) / len(afl_list)) if afl_list else None
    cc = (sum(cc_list) / len(cc_list)) if cc_list else None

    # ST: 1 - mean std of DWR within each KP (single sample -> 0.5 per §5.2)
    by_kp: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for s in sessions:
        by_kp[s["knowledge_point"]].append(s)

    kp_stds = [_pop_std([x["dwr"] for x in grp]) for grp in by_kp.values() if len(grp) >= 2]
    if kp_stds:
        st_val = clamp(1.0 - (sum(kp_stds) / len(kp_stds)), 0.0, 1.0)
    else:
        st_val = 0.5

    # LS: mean (dwr[i] - dwr[i-1]) / delta_days within each KP
    slopes: List[float] = []
    for grp in by_kp.values():
        if len(grp) < 2:
            continue
        ordered = sorted(grp, key=lambda x: x["start_ts"] or "")
        for i in range(1, len(ordered)):
            dt1 = ordered[i - 1]["dt"]
            dt2 = ordered[i]["dt"]
            if dt1 and dt2:
                delta_days = max((dt2 - dt1).total_seconds() / 86400.0, 1.0)
            else:
                delta_days = 1.0
            slopes.append((ordered[i]["dwr"] - ordered[i - 1]["dwr"]) / delta_days)
    ls_val = (sum(slopes) / len(slopes)) if slopes else None

    def _r(v: Optional[float]) -> Optional[float]:
        return round(v, 4) if v is not None and math.isfinite(v) else None

    return {
        "FCCR": _r(fccr),
        "AEC": _r(aec),
        "DI": _r(di),
        "FT": _r(ft),
        "DWR": _r(dwr),
        "CR": _r(cr),
        "NR": _r(nr),
        "AFL": _r(afl),
        "CC": _r(cc),
        "ST": _r(st_val),
        "LS": _r(ls_val),
    }


def compute_radar(sessions: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Compute 6-axis radar scores (0–100) and axis explanations (§4.3)."""
    n = len(sessions)
    raw = compute_raw_metrics(sessions)

    if n < PIT_MIN_SESSIONS:
        return {
            "ready": False,
            "session_count": n,
            "min_required": PIT_MIN_SESSIONS,
            "axes": RADAR_AXES,
            "scores": {ax: None for ax in RADAR_AXES},
            "raw_metrics": raw,
            "details": {},
        }

    # 1. 编译能力
    if raw["FCCR"] is not None and raw["AEC"] is not None:
        compile_score = (
            0.7 * clamp(raw["FCCR"], 0, 1)
            + 0.3 * clamp(1.0 / (1.0 + raw["AEC"]), 0, 1)
        ) * 100.0
    elif raw["FCCR"] is not None:
        compile_score = clamp(raw["FCCR"], 0, 1) * 100.0
    else:
        compile_score = None

    # 2. 调试能力 (DI >= 1 so 2/(1+DI) maps DI=1 -> 1.0, DI=3 -> 0.5)
    debug_parts = []
    if raw["DI"] is not None:
        debug_parts.append((0.5, clamp(2.0 / (1.0 + raw["DI"]), 0, 1)))
    if raw["FT"] is not None:
        debug_parts.append((0.5, clamp(1.0 / (1.0 + raw["FT"] / 30.0), 0, 1)))
    if debug_parts:
        w_sum = sum(w for w, _ in debug_parts)
        debug_score = (sum(w * v for w, v in debug_parts) / w_sum) * 100.0
    else:
        debug_score = None

    # 3. 算法实现 (normalize DWR against typical 0.65 difficulty-weighted ceiling)
    algo_score = (
        clamp(raw["DWR"] / 0.65, 0, 1) * 100.0 if raw["DWR"] is not None else None
    )

    # 4. 代码规范
    style_parts = []
    if raw["CR"] is not None:
        style_parts.append((0.30, clamp(raw["CR"] / 0.2, 0, 1)))
    if raw["NR"] is not None:
        style_parts.append((0.25, clamp(raw["NR"], 0, 1)))
    if raw["AFL"] is not None:
        style_parts.append((0.25, clamp(1.0 - min(raw["AFL"], 60.0) / 60.0, 0, 1)))
    if raw["CC"] is not None:
        style_parts.append((0.20, clamp(1.0 - min(raw["CC"], 10.0) / 10.0, 0, 1)))
    if style_parts:
        w_sum = sum(w for w, _ in style_parts)
        style_score = (sum(w * v for w, v in style_parts) / w_sum) * 100.0
    else:
        style_score = None

    # 5. 稳定性
    stability_score = (
        clamp(raw["ST"], 0, 1) * 100.0 if raw["ST"] is not None else None
    )

    # 6. 学习速度 (centered at 50 for flat slope; positive slope -> >50)
    speed_score = (
        clamp(0.5 + raw["LS"] * 12.0, 0, 1) * 100.0 if raw["LS"] is not None else None
    )

    def _s(v: Optional[float]) -> Optional[float]:
        return round(v, 1) if v is not None and math.isfinite(v) else None

    scores = {
        "编译能力": _s(compile_score),
        "调试能力": _s(debug_score),
        "算法实现": _s(algo_score),
        "代码规范": _s(style_score),
        "稳定性": _s(stability_score),
        "学习速度": _s(speed_score),
    }

    details = {
        "编译能力": {
            "score": scores["编译能力"],
            "raw": f"首次编译通过率 FCCR={raw['FCCR']}, 平均编译错误数 AEC={raw['AEC']}",
            "formula": "0.7 × FCCR + 0.3 × 1/(1+AEC)，规则近似归一化至 0–100（仅供参考）",
            "source": f"最近 {n} 次有效作答",
        },
        "调试能力": {
            "score": scores["调试能力"],
            "raw": f"通过作品平均迭代 DI={raw['DI']} 次, 平均修复耗时 FT={raw['FT']} 分钟",
            "formula": "0.5 × 2/(1+DI) + 0.5 × 1/(1+FT/30)，规则近似归一化至 0–100（仅供参考）",
            "source": f"最近 {n} 次有效作答",
        },
        "算法实现": {
            "score": scores["算法实现"],
            "raw": f"难度加权通过率 DWR={raw['DWR']}",
            "formula": "基于 Σ(通过率×难度/5)/题目数 规则近似映射至 0–100（仅供参考）",
            "source": f"最近 {n} 次有效作答",
        },
        "代码规范": {
            "score": scores["代码规范"],
            "raw": f"注释率 CR={raw['CR']}, 命名率 NR={raw['NR']}, 平均函数长 AFL={raw['AFL']}, 圈复杂度 CC={raw['CC']}",
            "formula": "0.30×CR/0.2 + 0.25×NR + 0.25×(1-AFL/60) + 0.20×(1-CC/10)（规则近似）",
            "source": f"最近 {n} 次有效作答中含代码提交的记录",
        },
        "稳定性": {
            "score": scores["稳定性"],
            "raw": f"同知识点难度加权通过率稳定系数 ST={raw['ST']}",
            "formula": "1 − 同知识点 DWR 标准差均值（规则近似，仅供参考）",
            "source": f"最近 {n} 次有效作答",
        },
        "学习速度": {
            "score": scores["学习速度"],
            "raw": f"同知识点平均日增量斜率 LS={raw['LS']}",
            "formula": "基于同知识点相邻作答 DWR 日均变化斜率映射至 0–100（50 为持平，仅供参考）",
            "source": f"最近 {n} 次有效作答",
        },
    }

    return {
        "ready": True,
        "session_count": n,
        "min_required": PIT_MIN_SESSIONS,
        "axes": RADAR_AXES,
        "scores": scores,
        "raw_metrics": raw,
        "details": details,
    }


def compute_io_analysis(
    sessions: List[Dict[str, Any]],
    selected_kps: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """Compute scatter quadrants, logarithmic marginal inflection points, and time blackholes (§4.4)."""
    valid = [s for s in sessions if s["duration_s"] > 0]
    if selected_kps:
        allowed = set(selected_kps)
        valid = [s for s in valid if s["knowledge_point"] in allowed]

    if not valid:
        return {
            "points": [],
            "median_time_min": 0.0,
            "median_pass_rate": 0.0,
            "max_time_min": 10.0,
            "quadrant_counts": {"高效区": 0, "深耕区": 0, "卡点区": 0, "敷衍区": 0},
            "marginal_curves": [],
            "marginal_empty_reason": "样本不足，暂不计算拐点",
            "blackholes": [],
        }

    times_min = [round(s["duration_s"] / 60.0, 2) for s in valid]
    pass_rates = [s["best_pass_rate"] for s in valid]
    med_t = round(float(median(times_min)), 2)
    med_p = round(float(median(pass_rates)), 4)
    max_t = round(max(times_min) * 1.1, 2)

    quad_counts = {"高效区": 0, "深耕区": 0, "卡点区": 0, "敷衍区": 0}
    points: List[Dict[str, Any]] = []

    for s, t_m, p in zip(valid, times_min, pass_rates):
        if t_m <= med_t and p >= med_p:
            quad = "高效区"
        elif t_m > med_t and p >= med_p:
            quad = "深耕区"
        elif t_m > med_t and p < med_p:
            quad = "卡点区"
        else:
            quad = "敷衍区"
        quad_counts[quad] += 1
        points.append(
            {
                "session_id": s["id"],
                "question_title": s["question_title"],
                "knowledge_point": s["knowledge_point"],
                "difficulty": s["difficulty"],
                "time_min": t_m,
                "pass_rate": round(p, 4),
                "dwr": s["dwr"],
                "submit_count": s["submit_count"],
                "quadrant": quad,
                "start_ts": s["start_ts"],
            }
        )

    # §4.4.2 Marginal benefit curve: p = a * ln(t) + b per KP
    by_kp: Dict[str, List[Tuple[float, float]]] = defaultdict(list)
    for pt in points:
        if pt["time_min"] > 0:
            by_kp[pt["knowledge_point"]].append((pt["time_min"], pt["pass_rate"]))

    marginal_curves: List[Dict[str, Any]] = []
    for kp, pairs in by_kp.items():
        if len(pairs) < PIT_MIN_SAMPLES_KP:
            continue
        xs = [math.log(t) for t, _ in pairs]
        ys = [p for _, p in pairs]
        n_kp = len(xs)
        mean_x = sum(xs) / n_kp
        mean_y = sum(ys) / n_kp
        sxx = sum((x - mean_x) ** 2 for x in xs)
        sxy = sum((x - mean_x) * (y - mean_y) for x, y in zip(xs, ys))
        if sxx < 1e-9:
            continue
        a = sxy / sxx
        b = mean_y - a * mean_x
        # Require strictly positive diminishing-return slope (handles TC07 all-1.0 pass rate where a==0)
        if a <= 1e-6:
            continue
        t_inflect = a / MARGINAL_THRESHOLD
        max_kp_t = max(t for t, _ in pairs)
        if t_inflect <= 0 or t_inflect > max_kp_t * 1.5:
            continue
        # Sample curve points for ECharts line rendering
        min_kp_t = max(1.0, min(t for t, _ in pairs))
        upper_t = max(max_kp_t, t_inflect * 1.1)
        curve_pts = []
        steps = 20
        for i in range(steps + 1):
            tv = min_kp_t + (upper_t - min_kp_t) * (i / steps)
            pv = clamp(a * math.log(tv) + b, 0.0, 1.0)
            curve_pts.append([round(tv, 2), round(pv, 4)])
        marginal_curves.append(
            {
                "knowledge_point": kp,
                "a": round(a, 4),
                "b": round(b, 4),
                "inflection_min": round(t_inflect, 1),
                "label": f"{kp}超过 {round(t_inflect, 1)} 分钟后，投入基本不再提升通过率",
                "curve_points": curve_pts,
            }
        )

    # §4.4.3 Time blackholes: duration > kp_median * 2 and pass_rate < 0.5, top 5 desc
    kp_med_time: Dict[str, float] = {}
    for kp, pairs in by_kp.items():
        kp_med_time[kp] = float(median([t for t, _ in pairs]))

    blackholes: List[Dict[str, Any]] = []
    for pt in points:
        kp_med = kp_med_time.get(pt["knowledge_point"], med_t)
        if pt["time_min"] > kp_med * BLACKHOLE_TIME_RATIO and pt["pass_rate"] < BLACKHOLE_PASS_MAX:
            blackholes.append(
                {
                    "session_id": pt["session_id"],
                    "question_title": pt["question_title"],
                    "knowledge_point": pt["knowledge_point"],
                    "time_min": pt["time_min"],
                    "kp_median_min": round(kp_med, 1),
                    "pass_rate": pt["pass_rate"],
                    "attribution": "投入明显偏高，建议复盘思路",
                }
            )
    blackholes.sort(key=lambda x: x["time_min"], reverse=True)
    blackholes = blackholes[:5]

    return {
        "points": points,
        "median_time_min": med_t,
        "median_pass_rate": med_p,
        "max_time_min": max_t,
        "quadrant_counts": quad_counts,
        "marginal_curves": marginal_curves,
        "marginal_empty_reason": None if marginal_curves else "样本不足，暂不计算拐点",
        "blackholes": blackholes,
    }


def _week_monday(dt: datetime) -> datetime:
    d = dt.date() - timedelta(days=dt.weekday())
    return datetime(d.year, d.month, d.day, tzinfo=TZ_CN)


def compute_trajectory(
    sessions: List[Dict[str, Any]],
    range_filter: str = "all",
    include_radar: bool = True,
) -> Dict[str, Any]:
    """Compute weekly growth trends and milestones (§4.5)."""
    valid = [s for s in sessions if s["dt"] is not None]
    if not valid:
        return {"weeks": [], "milestones": []}

    latest_dt = max(s["dt"] for s in valid)
    if range_filter == "2w":
        cutoff = latest_dt - timedelta(days=14)
        scoped = [s for s in valid if s["dt"] >= cutoff]
    elif range_filter == "6w":
        cutoff = latest_dt - timedelta(days=42)
        scoped = [s for s in valid if s["dt"] >= cutoff]
    else:
        scoped = valid

    if not scoped:
        return {"weeks": [], "milestones": []}

    by_week: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for s in scoped:
        mon = _week_monday(s["dt"])
        key = mon.strftime("%Y-%m-%d")
        by_week[key].append(s)

    sorted_keys = sorted(by_week.keys())
    weeks: List[Dict[str, Any]] = []
    cumulative_sessions: List[Dict[str, Any]] = []

    for idx, wk_start in enumerate(sorted_keys, start=1):
        grp = by_week[wk_start]
        mon_dt = datetime.strptime(wk_start, "%Y-%m-%d")
        sun_dt = mon_dt + timedelta(days=6)
        label = f"W{idx}"
        date_span = f"{mon_dt.strftime('%m/%d')}–{sun_dt.strftime('%m/%d')}"

        avg_dwr = round(sum(s["dwr"] for s in grp) / len(grp), 4)
        avg_pass = round(sum(s["best_pass_rate"] for s in grp) / len(grp), 4)
        dur_mins = [s["duration_s"] / 60.0 for s in grp if s["duration_s"] > 0]
        med_dur = round(float(median(dur_mins)), 1) if dur_mins else None
        avg_err = round(sum(s["total_errors"] for s in grp) / len(grp), 2)

        cumulative_sessions.extend(grp)
        radar_scores = compute_radar(cumulative_sessions)["scores"] if include_radar else {}

        weeks.append(
            {
                "label": label,
                "week_start": wk_start,
                "date_span": date_span,
                "count": len(grp),
                "avg_dwr": avg_dwr,
                "avg_pass_rate": avg_pass,
                "median_duration_min": med_dur,
                "avg_errors": avg_err,
                "radar_scores": radar_scores,
            }
        )

    # Auto-detect 3 milestones (§4.5)
    milestones: List[Dict[str, Any]] = []
    week_key_to_idx = {w["week_start"]: i for i, w in enumerate(weeks)}

    # 1. First difficulty >= 4 and pass_rate == 1
    for s in scoped:
        if s["difficulty"] >= 4 and s["best_pass_rate"] >= 0.9999:
            wk = _week_monday(s["dt"]).strftime("%Y-%m-%d")
            if wk in week_key_to_idx:
                wi = week_key_to_idx[wk]
                milestones.append(
                    {
                        "type": "hard_pass",
                        "week_index": wi,
                        "week_label": weeks[wi]["label"],
                        "value_dwr": weeks[wi]["avg_dwr"],
                        "value_pass": weeks[wi]["avg_pass_rate"],
                        "reason": f"首次通过高难度题（{s['question_title']}，难度 {s['difficulty']}）",
                    }
                )
            break

    # 2. First zero-error compilation
    for s in scoped:
        zero_err = False
        if s["code_versions"]:
            zero_err = any(
                cv.get("compile_ok") == 1 and (cv.get("error_count") or 0) == 0
                for cv in s["code_versions"]
            )
        else:
            zero_err = s["total_errors"] == 0 and s["submit_count"] > 0
        if zero_err:
            wk = _week_monday(s["dt"]).strftime("%Y-%m-%d")
            if wk in week_key_to_idx:
                wi = week_key_to_idx[wk]
                milestones.append(
                    {
                        "type": "zero_error",
                        "week_index": wi,
                        "week_label": weeks[wi]["label"],
                        "value_dwr": weeks[wi]["avg_dwr"],
                        "value_pass": weeks[wi]["avg_pass_rate"],
                        "reason": f"首次实现零编译错误（{s['question_title']}）",
                    }
                )
            break

    # 3. Error rate decreases for 2 consecutive weeks
    for i in range(2, len(weeks)):
        if weeks[i]["avg_errors"] < weeks[i - 1]["avg_errors"] < weeks[i - 2]["avg_errors"]:
            milestones.append(
                {
                    "type": "error_drop_2w",
                    "week_index": i,
                    "week_label": weeks[i]["label"],
                    "value_dwr": weeks[i]["avg_dwr"],
                    "value_pass": weeks[i]["avg_pass_rate"],
                    "reason": f"平均错误数连续两周下降（{weeks[i-2]['avg_errors']} → {weeks[i-1]['avg_errors']} → {weeks[i]['avg_errors']}）",
                }
            )
            break

    return {"weeks": weeks, "milestones": milestones}


def compute_all_kp_mastery(
    conn: sqlite3.Connection,
    sessions: List[Dict[str, Any]],
    course_ctx: Optional[Dict[str, Any]] = None,
) -> List[Dict[str, Any]]:
    """Compute rule-approximated KP mastery (§5.3) and prerequisite diagnostics for active course KPs."""
    ctx = course_ctx or get_course_context(conn, DEFAULT_COURSE_ID)
    kps = ctx["knowledge_points"]
    prereqs_map = ctx["prerequisites"]
    cid = ctx["id"]

    if cid == ALL_COURSES_ID:
        q_rows = conn.execute(
            "SELECT id, title, knowledge_point, difficulty FROM question ORDER BY difficulty ASC, id ASC"
        ).fetchall()
    else:
        q_rows = conn.execute(
            "SELECT id, title, knowledge_point, difficulty FROM question WHERE COALESCE(course_id, 'data_structures') = ? ORDER BY difficulty ASC, id ASC",
            (cid,),
        ).fetchall()

    q_by_kp: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for r in q_rows:
        q_by_kp[r["knowledge_point"]].append(dict(r))

    ref_now = max((s["dt"] for s in sessions if s["dt"]), default=datetime.now(TZ_CN))
    cutoff_30d = ref_now - timedelta(days=30)

    by_kp: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for s in sessions:
        by_kp[s["knowledge_point"]].append(s)

    results: List[Dict[str, Any]] = []
    mastery_map: Dict[str, float] = {}

    for kp in kps:
        grp = by_kp.get(kp, [])
        recent = [s for s in grp if s["dt"] and s["dt"] >= cutoff_30d]
        basis = recent if recent else grp

        total_q = len(q_by_kp.get(kp, []))
        attempted_qids = {s["question_id"] for s in grp if s["question_id"] is not None}
        unattempted = max(0, total_q - len(attempted_qids))

        if not basis:
            mastery = 0.0
            avg_pass = 0.0
            evidence = f"近 30 天 0 次作答，题库尚有 {unattempted} 道题未练习（规则近似）"
        else:
            dwr_mean = sum(s["dwr"] for s in basis) / len(basis)
            avg_iter = sum(s["submit_count"] for s in basis) / len(basis)
            passed = [s for s in basis if s["best_pass_rate"] >= 0.9999]
            avg_passed_diff = (
                sum(s["difficulty"] for s in passed) / len(passed) if passed else 0.0
            )
            mastery = clamp(
                0.5 * dwr_mean
                + 0.3 * (1.0 - min(avg_iter, 5.0) / 5.0)
                + 0.2 * (avg_passed_diff / 5.0),
                0.0,
                1.0,
            )
            avg_pass = sum(s["best_pass_rate"] for s in basis) / len(basis)
            scope_label = "近 30 天" if recent else "历史累计"
            evidence = (
                f"{scope_label} {len(basis)} 次作答，平均通过率 {avg_pass:.2f}，"
                f"规则近似掌握度 {mastery:.2f}（仅供参考）"
            )

        mastery_map[kp] = round(mastery, 3)
        sort_key = (1.0 - mastery) * (1.0 + unattempted * 0.2)
        results.append(
            {
                "knowledge_point": kp,
                "mastery": round(mastery, 3),
                "attempt_count": len(basis),
                "total_attempts": len(grp),
                "unattempted_questions": unattempted,
                "avg_pass_rate": round(avg_pass, 3),
                "sort_key": round(sort_key, 4),
                "evidence": evidence,
                "prerequisites": prereqs_map.get(kp, []),
                "weak_prereqs": [],
                "prereq_advice": None,
                "recommended_question": (
                    {"id": q_by_kp[kp][0]["id"], "title": q_by_kp[kp][0]["title"]}
                    if q_by_kp.get(kp)
                    else None
                ),
            }
        )

    # Attach prerequisite chain diagnostics (v1.1/v1.2)
    for item in results:
        kp = item["knowledge_point"]
        prereqs = prereqs_map.get(kp, [])
        weak_p = []
        for pk in prereqs:
            pm = mastery_map.get(pk, 0.0)
            if pm < PREREQ_MASTERY_THRESHOLD:
                rec_q = q_by_kp[pk][0] if q_by_kp.get(pk) else None
                weak_p.append(
                    {
                        "knowledge_point": pk,
                        "mastery": pm,
                        "question_id": rec_q["id"] if rec_q else None,
                        "question_title": rec_q["title"] if rec_q else None,
                    }
                )
        weak_p.sort(key=lambda x: x["mastery"])
        item["weak_prereqs"] = weak_p
        if weak_p:
            names = "、".join(f"{w['knowledge_point']}（{w['mastery']:.2f}）" for w in weak_p)
            item["prereq_advice"] = f"前置知识点掌握度偏低：{names}，建议先回补前置基础题"

    return results


def compute_weak_knowledge_points(
    conn: sqlite3.Connection,
    sessions: List[Dict[str, Any]],
    course_ctx: Optional[Dict[str, Any]] = None,
) -> List[Dict[str, Any]]:
    """Return top-3 weak KPs (§4.6.2) with prerequisite chain attribution."""
    all_kps = compute_all_kp_mastery(conn, sessions, course_ctx=course_ctx)
    all_kps.sort(key=lambda x: x["sort_key"], reverse=True)
    return all_kps[:3]


def compute_error_matrix(
    sessions: List[Dict[str, Any]],
    course_ctx: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Compute Nx8 Knowledge-Point x Error-Label matrix for active course."""
    kps = (course_ctx["knowledge_points"] if course_ctx else SUPPORTED_KNOWLEDGE_POINTS)
    # In cross-course 'all' mode with many KPs, focus on KPs that actually have sessions (up to 12)
    if course_ctx and course_ctx.get("is_all") and len(kps) > 10:
        seen = []
        for s in sessions:
            if s["knowledge_point"] not in seen:
                seen.append(s["knowledge_point"])
        if seen:
            kps = seen[:12]

    kp_idx = {kp: i for i, kp in enumerate(kps)}
    err_idx = {lb: i for i, lb in enumerate(ERROR_LABELS)}
    counts = [[0 for _ in ERROR_LABELS] for _ in kps]

    for s in sessions:
        ki = kp_idx.get(s["knowledge_point"])
        if ki is None:
            continue
        for cv in s.get("code_versions") or []:
            for lb in cv.get("error_types_list") or []:
                ei = err_idx.get(lb)
                if ei is not None:
                    counts[ki][ei] += 1

    cells: List[List[int]] = []
    max_val = 0
    top_hotspot = None
    for ki, kp in enumerate(kps):
        for ei, lb in enumerate(ERROR_LABELS):
            v = counts[ki][ei]
            cells.append([ei, ki, v])
            if v > max_val:
                max_val = v
                top_hotspot = {"knowledge_point": kp, "error_label": lb, "count": v}

    err_totals = [
        {"label": lb, "count": sum(counts[ki][ei] for ki in range(len(kps)))}
        for ei, lb in enumerate(ERROR_LABELS)
    ]
    kp_totals = [
        {"knowledge_point": kp, "count": sum(counts[ki])}
        for ki, kp in enumerate(kps)
    ]

    return {
        "knowledge_points": kps,
        "error_labels": ERROR_LABELS,
        "cells": cells,
        "max_count": max_val,
        "total_errors": sum(x["count"] for x in err_totals),
        "top_hotspot": top_hotspot,
        "error_totals": sorted(err_totals, key=lambda x: x["count"], reverse=True),
        "kp_totals": sorted(kp_totals, key=lambda x: x["count"], reverse=True),
    }


def _auto_dag_coords(kps: List[str], prereqs: Dict[str, List[str]]) -> Dict[str, Tuple[int, int]]:
    """Compute clean left-to-right topological layer coordinates for any course prerequisite DAG."""
    layers: Dict[str, int] = {}
    kp_set = set(kps)

    def _depth(node: str, visiting: set) -> int:
        if node in layers:
            return layers[node]
        if node in visiting:
            return 0
        visiting.add(node)
        ps = [p for p in prereqs.get(node, []) if p in kp_set and p != node]
        d = 0 if not ps else 1 + max(_depth(p, visiting) for p in ps)
        visiting.remove(node)
        layers[node] = d
        return d

    for kp in kps:
        _depth(kp, set())

    by_layer: Dict[int, List[str]] = defaultdict(list)
    for kp in kps:
        by_layer[layers.get(kp, 0)].append(kp)

    sorted_layers = sorted(by_layer.keys())
    num_layers = max(1, len(sorted_layers))
    coords: Dict[str, Tuple[int, int]] = {}
    for li, l_key in enumerate(sorted_layers):
        grp = by_layer[l_key]
        x = 80 if num_layers == 1 else int(80 + li * (720 / max(1, num_layers - 1)))
        m = len(grp)
        for j, kp in enumerate(grp):
            y = 165 if m == 1 else int(55 + j * (220 / max(1, m - 1)))
            coords[kp] = (x, y)
    return coords


def compute_kp_prerequisite_graph(
    conn: sqlite3.Connection,
    sessions: List[Dict[str, Any]],
    course_ctx: Optional[Dict[str, Any]] = None,
    precomputed_mastery: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Return prerequisite DAG with rule-approximated mastery values for active course."""
    ctx = course_ctx or get_course_context(conn, DEFAULT_COURSE_ID)
    all_kps = (
        list(precomputed_mastery)
        if precomputed_mastery is not None
        else compute_all_kp_mastery(conn, sessions, course_ctx=ctx)
    )

    # In cross-course 'all' mode, cap to 12 practiced/first KPs to keep graph clean
    if ctx.get("is_all") and len(all_kps) > 10:
        practiced = [x for x in all_kps if x["total_attempts"] > 0]
        all_kps = (practiced if practiced else all_kps)[:10]

    kp_names = [x["knowledge_point"] for x in all_kps]
    kp_set = set(kp_names)

    if ctx["id"] == DEFAULT_COURSE_ID:
        coords = {
            "顺序表": (80, 170),
            "串": (260, 60),
            "链表": (260, 230),
            "栈与队列": (440, 230),
            "树": (620, 170),
            "查找": (800, 70),
            "排序": (800, 170),
            "图": (800, 270),
        }
    else:
        coords = _auto_dag_coords(kp_names, ctx["prerequisites"])

    nodes = []
    for item in all_kps:
        kp = item["knowledge_point"]
        x, y = coords.get(kp, (400, 150))
        nodes.append(
            {
                "name": kp,
                "x": x,
                "y": y,
                "mastery": item["mastery"],
                "attempt_count": item["total_attempts"],
                "avg_pass_rate": item["avg_pass_rate"],
                "weak_prereqs": item["weak_prereqs"],
                "prereq_advice": item["prereq_advice"],
                "recommended_question": item["recommended_question"],
            }
        )
    edges = []
    for target in kp_names:
        for src in ctx["prerequisites"].get(target, []):
            if src in kp_set:
                edges.append({"source": src, "target": target})
    return {"nodes": nodes, "edges": edges}


def create_snapshot(
    conn: sqlite3.Connection,
    sessions: List[Dict[str, Any]],
    period_start: Optional[str] = None,
    period_end: Optional[str] = None,
    created_ts: Optional[str] = None,
    course_id: str = DEFAULT_COURSE_ID,
) -> Dict[str, Any]:
    """Create an immutable snapshot record (§4.5 + v1.2 course_id)."""
    radar = compute_radar(sessions)
    today = datetime.now(TZ_CN)
    mon = _week_monday(today)
    sun = mon + timedelta(days=6)
    p_start = period_start or mon.strftime("%Y-%m-%d")
    p_end = period_end or sun.strftime("%Y-%m-%d")
    c_ts = created_ts or now_iso()

    cur = conn.execute(
        """
        INSERT INTO snapshot(period_start, period_end, radar_json, metrics_json, created_ts, course_id)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (
            p_start,
            p_end,
            json.dumps(radar["scores"], ensure_ascii=False),
            json.dumps(radar["raw_metrics"], ensure_ascii=False),
            c_ts,
            course_id,
        ),
    )
    return {
        "id": cur.lastrowid,
        "period_start": p_start,
        "period_end": p_end,
        "radar": radar["scores"],
        "metrics": radar["raw_metrics"],
        "created_ts": c_ts,
        "course_id": course_id,
    }


def ensure_weekly_snapshot(
    conn: sqlite3.Connection,
    sessions: List[Dict[str, Any]],
    course_id: str = DEFAULT_COURSE_ID,
) -> None:
    """Lazily create this week's Monday snapshot for the course if missing."""
    if len(sessions) < PIT_MIN_SESSIONS:
        return
    today = datetime.now(TZ_CN)
    mon_str = _week_monday(today).strftime("%Y-%m-%d")
    exists = conn.execute(
        "SELECT id FROM snapshot WHERE period_start = ? AND COALESCE(course_id, 'data_structures') = ? LIMIT 1",
        (mon_str, course_id),
    ).fetchone()
    if not exists:
        create_snapshot(conn, sessions, period_start=mon_str, course_id=course_id)


def list_snapshots(
    conn: sqlite3.Connection,
    course_id: Optional[str] = None,
) -> List[Dict[str, Any]]:
    if course_id and course_id != ALL_COURSES_ID:
        rows = conn.execute(
            "SELECT * FROM snapshot WHERE COALESCE(course_id, 'data_structures') = ? ORDER BY period_start ASC, id ASC",
            (course_id,),
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT * FROM snapshot ORDER BY period_start ASC, id ASC"
        ).fetchall()
    out = []
    for r in rows:
        out.append(
            {
                "id": r["id"],
                "period_start": r["period_start"],
                "period_end": r["period_end"],
                "radar": json.loads(r["radar_json"] or "{}"),
                "metrics": json.loads(r["metrics_json"] or "{}"),
                "created_ts": r["created_ts"],
                "course_id": r["course_id"] if "course_id" in r.keys() else DEFAULT_COURSE_ID,
            }
        )
    return out
