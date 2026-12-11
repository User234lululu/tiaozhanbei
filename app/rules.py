"""Ten explainable diagnostic rules with traceable evidence (§4.6.1)."""
import json
import math
import sqlite3
from collections import defaultdict
from typing import Any, Dict, List, Optional

from app.analysis import analyze_code
from app.config import (
    ALL_COURSES_ID,
    DEFAULT_COURSE_ID,
    POINTER_KNOWLEDGE_POINTS,
    RULE_SEVERITY_ORDER,
    RULE_THRESHOLDS,
    SUPPORTED_KNOWLEDGE_POINTS,
)
from app.courses import get_course_context
from app.metrics import compute_io_analysis, compute_trajectory, now_iso

RULE_META: Dict[str, Dict[str, str]] = {
    "R1": {
        "conclusion": "语法错误占比偏高，当前仍停留在语法层，尚未顺畅进入算法思考",
        "advice": "做 10 道同知识点编译练习，只求一次编译通过",
    },
    "R2": {
        "conclusion": "类型不匹配错误集中在指针相关知识点，指针与类型理解尚不牢固",
        "advice": "回补指针与类型转换，重看 2 个示例",
    },
    "R3": {
        "conclusion": "通过作品的平均迭代次数偏高，一次写对的颗粒度偏粗",
        "advice": "提交前先写伪代码再敲键盘",
    },
    "R4": {
        "conclusion": "卡点区作答占比偏高，当前时间投入结构失衡",
        "advice": "先补卡点题的前置知识点，不要硬磕",
    },
    "R5": {
        "conclusion": "敷衍区作答占比偏高，存在动手过快与读题不足的现象",
        "advice": "每题先写 3 行思路注释再编码",
    },
    "R6": {
        "conclusion": "代码注释率偏低，整体可读性有待提升",
        "advice": "每个函数至少 2 行注释",
    },
    "R7": {
        "conclusion": "平均函数长度偏长，代码存在过程化过度倾向",
        "advice": "拆函数，单函数控制在 30 行内",
    },
    "R8": {
        "conclusion": "学习斜率连续 3 周为负，近期状态有所下滑或题目偏难",
        "advice": "降低难度档，先恢复正确率",
    },
    "R9": {
        "conclusion": "部分知识点通过率波动较大，掌握水平尚不稳定",
        "advice": "该知识点做 3 道变式题检验",
    },
    "R10": {
        "conclusion": "存在题库已覆盖但尚未作答的知识点，练习存在覆盖缺口",
        "advice": "该知识点至少做 2 道",
    },
}


def _collect_session_errors(sessions: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Return list of (session_id, kp, label, question_title) for every recorded error."""
    out: List[Dict[str, Any]] = []
    for s in sessions:
        cvs = s.get("code_versions") or []
        if cvs:
            for cv in cvs:
                for label in cv.get("error_types_list") or []:
                    out.append(
                        {
                            "session_id": s["id"],
                            "kp": s["knowledge_point"],
                            "label": label,
                            "title": s["question_title"],
                        }
                    )
    return out


def _std(values: List[float]) -> float:
    if len(values) < 2:
        return 0.0
    m = sum(values) / len(values)
    return math.sqrt(sum((v - m) ** 2 for v in values) / len(values))


def evaluate_rules(
    conn: sqlite3.Connection,
    sessions: List[Dict[str, Any]],
    io_data: Optional[Dict[str, Any]] = None,
    trajectory_data: Optional[Dict[str, Any]] = None,
    persist: bool = False,
    course_ctx: Optional[Dict[str, Any]] = None,
) -> List[Dict[str, Any]]:
    """Evaluate all 10 diagnostic rules (R1–R10) for active course context (§4.6.1 + v1.2)."""
    ctx = course_ctx or get_course_context(conn, DEFAULT_COURSE_ID)
    active_kps = ctx["knowledge_points"]
    pointer_kps = set(ctx.get("pointer_kps") or POINTER_KNOWLEDGE_POINTS)
    if io_data is None:
        io_data = compute_io_analysis(sessions)
    if trajectory_data is None:
        trajectory_data = compute_trajectory(sessions, "all", include_radar=False)

    session_map = {s["id"]: s for s in sessions}
    hits: List[Dict[str, Any]] = []

    def _add_hit(rule_id: str, value: float, summary: str, evidence_ids: List[int], extra_notes: Optional[List[str]] = None) -> None:
        uniq_ids = list(dict.fromkeys(evidence_ids))
        records = []
        for sid in uniq_ids[:20]:
            s = session_map.get(sid)
            if s:
                records.append(
                    {
                        "session_id": sid,
                        "question_title": s["question_title"],
                        "knowledge_point": s["knowledge_point"],
                        "start_ts": (s["start_ts"] or "")[:16],
                        "pass_rate": round(s["best_pass_rate"], 2),
                        "duration_min": round(s["duration_s"] / 60.0, 1),
                    }
                )
        hits.append(
            {
                "rule_id": rule_id,
                "conclusion": RULE_META[rule_id]["conclusion"],
                "advice": RULE_META[rule_id]["advice"],
                "value": round(value, 4),
                "metric_summary": summary,
                "evidence_session_ids": uniq_ids,
                "evidence_records": records,
                "extra_notes": extra_notes or [],
            }
        )

    errors = _collect_session_errors(sessions)
    total_err = len(errors)

    # R1: syntax errors / total errors > 0.5
    if total_err > 0:
        syntax_errs = [e for e in errors if e["label"] == "语法错误"]
        ratio = len(syntax_errs) / total_err
        if ratio > RULE_THRESHOLDS["R1"]:
            _add_hit(
                "R1",
                ratio,
                f"语法错误占比 {ratio*100:.1f}%（{len(syntax_errs)}/{total_err}，阈值 > 50%）",
                [e["session_id"] for e in syntax_errs],
            )

    # R2: type mismatch ratio > 0.3 and concentrated in pointer/complex KPs
    if total_err > 0:
        tm_errs = [e for e in errors if e["label"] == "类型不匹配"]
        tm_ratio = len(tm_errs) / total_err
        if tm_ratio > RULE_THRESHOLDS["R2"] and tm_errs:
            ptr_tm = [e for e in tm_errs if e["kp"] in pointer_kps]
            ptr_share = len(ptr_tm) / len(tm_errs)
            if ptr_share >= RULE_THRESHOLDS["R2_POINTER_SHARE"]:
                ptr_names = "/".join(sorted(pointer_kps))
                _add_hit(
                    "R2",
                    tm_ratio,
                    f"类型不匹配占比 {tm_ratio*100:.1f}%，其中 {ptr_share*100:.0f}% 集中在重点关联知识点（{ptr_names}）",
                    [e["session_id"] for e in ptr_tm],
                )

    # R3: passed sessions avg submit_count > 4
    passed = [s for s in sessions if s["best_pass_rate"] >= 0.9999 and s["submit_count"] > 0]
    if passed:
        avg_iter = sum(s["submit_count"] for s in passed) / len(passed)
        if avg_iter > RULE_THRESHOLDS["R3"]:
            high_iter = [s["id"] for s in passed if s["submit_count"] > RULE_THRESHOLDS["R3"]]
            _add_hit(
                "R3",
                avg_iter,
                f"通过作品平均提交 {avg_iter:.2f} 次（阈值 > 4 次）",
                high_iter or [s["id"] for s in passed],
            )

    # R4 & R5: quadrant ratios
    pts = io_data.get("points") or []
    if pts:
        stuck_pts = [p for p in pts if p["quadrant"] == "卡点区"]
        stuck_ratio = len(stuck_pts) / len(pts)
        if stuck_ratio > RULE_THRESHOLDS["R4"]:
            _add_hit(
                "R4",
                stuck_ratio,
                f"卡点区占比 {stuck_ratio*100:.1f}%（{len(stuck_pts)}/{len(pts)}，阈值 > 40%）",
                [p["session_id"] for p in stuck_pts],
            )

        perf_pts = [p for p in pts if p["quadrant"] == "敷衍区"]
        perf_ratio = len(perf_pts) / len(pts)
        if perf_ratio > RULE_THRESHOLDS["R5"]:
            _add_hit(
                "R5",
                perf_ratio,
                f"敷衍区占比 {perf_ratio*100:.1f}%（{len(perf_pts)}/{len(pts)}，阈值 > 30%）",
                [p["session_id"] for p in perf_pts],
            )

    # R6 & R7: comment ratio < 0.05; avg function length > 60
    cr_samples = []
    afl_samples = []
    for s in sessions:
        cvs = s.get("code_versions") or []
        if not cvs:
            continue
        latest = cvs[-1]
        content = latest.get("content") or ""
        if content.strip():
            st = analyze_code(content)
            if st["lines"] > 0:
                cr_samples.append((s["id"], st["comment_ratio"]))
                afl_samples.append((s["id"], st["avg_func_len"]))
        elif (latest.get("lines") or 0) > 0:
            cr_samples.append((s["id"], float(latest.get("comment_lines") or 0) / float(latest["lines"])))

    if cr_samples:
        avg_cr = sum(v for _, v in cr_samples) / len(cr_samples)
        if avg_cr < RULE_THRESHOLDS["R6"]:
            low_cr_ids = [sid for sid, v in cr_samples if v < RULE_THRESHOLDS["R6"]]
            _add_hit(
                "R6",
                avg_cr,
                f"平均注释率 {avg_cr*100:.2f}%（阈值 < 5.0%）",
                low_cr_ids or [sid for sid, _ in cr_samples],
            )

    if afl_samples:
        avg_afl = sum(v for _, v in afl_samples) / len(afl_samples)
        if avg_afl > RULE_THRESHOLDS["R7"]:
            long_ids = [sid for sid, v in afl_samples if v > RULE_THRESHOLDS["R7"]]
            _add_hit(
                "R7",
                avg_afl,
                f"平均函数长度 {avg_afl:.1f} 行（阈值 > 60 行）",
                long_ids or [sid for sid, _ in afl_samples],
            )

    # R8: learning slope negative for 3 consecutive weeks
    weeks = trajectory_data.get("weeks") or []
    if len(weeks) >= 4:
        neg_streak = 0
        max_streak = 0
        streak_weeks: List[str] = []
        best_weeks: List[str] = []
        for i in range(1, len(weeks)):
            if weeks[i]["avg_dwr"] < weeks[i - 1]["avg_dwr"]:
                neg_streak += 1
                if not streak_weeks:
                    streak_weeks.append(weeks[i - 1]["label"])
                streak_weeks.append(weeks[i]["label"])
                if neg_streak > max_streak:
                    max_streak = neg_streak
                    best_weeks = list(streak_weeks)
            else:
                neg_streak = 0
                streak_weeks = []
        if max_streak >= RULE_THRESHOLDS["R8"]:
            recent_ids = [s["id"] for s in sessions[-10:]]
            _add_hit(
                "R8",
                float(max_streak),
                f"周均难度加权通过率连续 {max_streak} 周下降（{' → '.join(best_weeks)}）",
                recent_ids,
                extra_notes=[f"连续下滑周次：{' → '.join(best_weeks)}"],
            )

    # R9: pass-rate std within same KP > 0.35
    by_kp: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for s in sessions:
        by_kp[s["knowledge_point"]].append(s)

    unstable_kps = []
    unstable_ids: List[int] = []
    max_std = 0.0
    for kp, grp in by_kp.items():
        if len(grp) < 2:
            continue
        sd = _std([x["best_pass_rate"] for x in grp])
        if sd > RULE_THRESHOLDS["R9"]:
            unstable_kps.append(f"{kp}（标准差 {sd:.2f}）")
            unstable_ids.extend(x["id"] for x in grp)
            max_std = max(max_std, sd)
    if unstable_kps:
        _add_hit(
            "R9",
            max_std,
            f"同知识点通过率标准差超 0.35：{'、'.join(unstable_kps)}",
            unstable_ids,
            extra_notes=unstable_kps,
        )

    # R10: KP exists in active course question bank with >0 questions, but 0 sessions
    if ctx["id"] == ALL_COURSES_ID:
        q_kps = {
            r["knowledge_point"]
            for r in conn.execute("SELECT DISTINCT knowledge_point FROM question").fetchall()
        }
    else:
        q_kps = {
            r["knowledge_point"]
            for r in conn.execute(
                "SELECT DISTINCT knowledge_point FROM question WHERE COALESCE(course_id, 'data_structures') = ?",
                (ctx["id"],),
            ).fetchall()
        }
    practiced_kps = {s["knowledge_point"] for s in sessions}
    missing_kps = [kp for kp in active_kps if kp in q_kps and kp not in practiced_kps]
    if missing_kps:
        _add_hit(
            "R10",
            float(len(missing_kps)),
            f"有 {len(missing_kps)} 个知识点尚未作答：{'、'.join(missing_kps)}",
            [],
            extra_notes=[f"未作答知识点：{'、'.join(missing_kps)}"],
        )

    # Sort by severity order (§4.6.1)
    rank = {rid: i for i, rid in enumerate(RULE_SEVERITY_ORDER)}
    hits.sort(key=lambda h: rank.get(h["rule_id"], 99))

    if persist:
        ts = now_iso()
        conn.execute("DELETE FROM rule_hit")
        for h in hits:
            sid = h["evidence_session_ids"][0] if h["evidence_session_ids"] else None
            conn.execute(
                """
                INSERT INTO rule_hit(session_id, rule_id, value, evidence_json, created_ts)
                VALUES (?, ?, ?, ?, ?)
                """,
                (
                    sid,
                    h["rule_id"],
                    h["value"],
                    json.dumps(h["evidence_session_ids"], ensure_ascii=False),
                    ts,
                ),
            )

    return hits


def attach_blackhole_attributions(
    blackholes: List[Dict[str, Any]],
    rule_hits: List[Dict[str, Any]],
    kp_mastery_list: Optional[List[Dict[str, Any]]] = None,
) -> List[Dict[str, Any]]:
    """Map highest-severity rule + prerequisite chain hint onto each time blackhole (§4.4.3 + v1.1)."""
    kp_map = {item["knowledge_point"]: item for item in (kp_mastery_list or [])}
    for bh in blackholes:
        sid = bh["session_id"]
        matched = None
        for h in rule_hits:
            if sid in h["evidence_session_ids"]:
                matched = f"[{h['rule_id']}] {h['conclusion']}"
                break
        base_attr = matched or "投入明显偏高，建议复盘思路"

        kp_info = kp_map.get(bh["knowledge_point"])
        bh["prereq_hint"] = None
        bh["prereq_question_id"] = None
        bh["prereq_question_title"] = None
        if kp_info and kp_info.get("weak_prereqs"):
            top_p = kp_info["weak_prereqs"][0]
            bh["prereq_hint"] = (
                f"前置「{top_p['knowledge_point']}」近似掌握度偏低（{top_p['mastery']:.2f}），建议先回补"
            )
            bh["prereq_question_id"] = top_p.get("question_id")
            bh["prereq_question_title"] = top_p.get("question_title")
            bh["attribution"] = f"{base_attr}；{bh['prereq_hint']}"
        else:
            bh["attribution"] = base_attr
    return blackholes
