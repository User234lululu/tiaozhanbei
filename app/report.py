"""Report data assembler for P6 printable / PDF export view (§4.6.3 + v1.2 multi-course)."""
import sqlite3
from typing import Any, Dict

from app.config import DEFAULT_COURSE_ID
from app.courses import get_course_context
from app.metrics import (
    compute_all_kp_mastery,
    compute_error_matrix,
    compute_io_analysis,
    compute_radar,
    compute_trajectory,
    list_snapshots,
    load_enriched_sessions,
    now_iso,
)
from app.rules import attach_blackhole_attributions, evaluate_rules


def assemble_report(conn: sqlite3.Connection, course_id: str = DEFAULT_COURSE_ID) -> Dict[str, Any]:
    """Assemble all sections required by P6 report in exact §4.6.3 order for active course."""
    ctx = get_course_context(conn, course_id)
    sessions = load_enriched_sessions(conn, course_id=ctx["id"])
    sample_cnt = sum(1 for s in sessions if s["is_sample"] == 1)
    real_cnt = sum(1 for s in sessions if s["is_sample"] == 0)
    is_sample_only = sample_cnt > 0 and real_cnt == 0

    radar = compute_radar(sessions)
    io_data = compute_io_analysis(sessions)
    trajectory = compute_trajectory(sessions, "all", include_radar=False)
    rules = evaluate_rules(
        conn, sessions, io_data=io_data, trajectory_data=trajectory, persist=False, course_ctx=ctx
    )
    all_kp_mastery = compute_all_kp_mastery(conn, sessions, course_ctx=ctx)
    io_data["blackholes"] = attach_blackhole_attributions(io_data["blackholes"], rules, all_kp_mastery)
    weak_kps = sorted(all_kp_mastery, key=lambda x: x["sort_key"], reverse=True)[:3]
    error_matrix = compute_error_matrix(sessions, course_ctx=ctx)
    snapshots = list_snapshots(conn, course_id=ctx["id"])

    baseline = snapshots[0] if snapshots else None

    valid_dur = [s["duration_s"] for s in sessions if s["duration_s"] > 0]
    total_duration_min = round(sum(valid_dur) / 60.0, 1)
    avg_pass = (
        round(sum(s["best_pass_rate"] for s in sessions) / len(sessions), 4)
        if sessions
        else None
    )
    consulted_cnt = sum(1 for s in sessions if s["consulted"] == 1)

    dates = [s["start_ts"][:10] for s in sessions if s["start_ts"]]
    time_span = f"{min(dates)} 至 {max(dates)}" if dates else "暂无记录"

    if is_sample_only:
        data_source_text = f"《{ctx['name']}》示例数据（模拟记录，非真实作答，仅供演示）"
    elif sample_cnt > 0 and real_cnt > 0:
        data_source_text = f"《{ctx['name']}》本地记录（真实 {real_cnt} 条 + 示例 {sample_cnt} 条）"
    elif real_cnt > 0:
        data_source_text = f"《{ctx['name']}》本地真实作答与导入记录（共 {real_cnt} 条）"
    else:
        data_source_text = f"《{ctx['name']}》暂无作答记录"

    return {
        "course_id": ctx["id"],
        "course_name": ctx["name"],
        "title": f"码迹 CodeTrail · 《{ctx['name']}》编程能力成长画像与投入产出分析报告",
        "generated_at": now_iso().replace("T", " "),
        "is_sample_only": is_sample_only,
        "has_sample": sample_cnt > 0,
        "data_source": data_source_text,
        "summary": {
            "total_sessions": len(sessions),
            "total_duration_min": total_duration_min,
            "avg_pass_rate": avg_pass,
            "time_span": time_span,
            "consulted_count": consulted_cnt,
            "consulted_note": "「是否查阅资料」为主观自报字段，仅供参考",
        },
        "radar": radar,
        "baseline_snapshot": baseline,
        "trajectory": trajectory,
        "io_analysis": io_data,
        "error_matrix": error_matrix,
        "all_kp_mastery": all_kp_mastery,
        "rules": rules,
        "weak_kps": weak_kps,
    }
