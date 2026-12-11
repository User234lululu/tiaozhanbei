"""Deterministic 40-record sample dataset generator (§3.2, seed=20261211)."""
import json
import random
import sqlite3
from datetime import datetime, timedelta
from typing import Dict, List

from app.analysis import analyze_code
from app.config import (
    ALL_COURSES_ID,
    DEFAULT_COURSE_ID,
    POINTER_KNOWLEDGE_POINTS,
    SAMPLE_COUNT,
    SAMPLE_SEED,
    SUPPORTED_KNOWLEDGE_POINTS,
)
from app.courses import get_course_context, list_courses
from app.metrics import (
    TZ_CN,
    clamp,
    create_snapshot,
    load_enriched_sessions,
)


def _synth_c_code(
    title: str,
    kp: str,
    comment_ratio_target: float,
    func_len_target: int,
    rng: random.Random,
    seq: int = 1,
    total_seq: int = 1,
    err_labels: List[str] = None,
) -> str:
    """Generate realistic evolving C code across submissions so Process Replay Diff is meaningful."""
    err_labels = err_labels or []
    is_final = seq == total_seq
    lines: List[str] = [
        "#include <stdio.h>",
        "#include <stdlib.h>",
        "",
    ]
    n_comments = max(0, int(round(func_len_target * comment_ratio_target)))
    if n_comments > 0:
        lines.append(f"/* {title} ({kp}) - 第 {seq} 次提交 */")
    lines.append("int solve(int n) {")
    lines.append("    int total = 0;")
    lines.append("    int count = n;")

    if "类型不匹配" in err_labels:
        lines.append("    int *ptr = n;  /* 待修正：整型直接赋给指针导致类型不匹配 */")
    elif "指针与内存" in err_labels:
        lines.append("    int *node = NULL;")
        lines.append("    total += *node;  /* 待修正：空指针解引用风险 */")
    elif "语法错误" in err_labels:
        lines.append("    int step = 1  /* 待修正：缺少分号 */")
    elif "数组与越界" in err_labels:
        lines.append("    int buf[4] = {1, 2, 3, 4};")
        lines.append("    total += buf[n];  /* 待修正：未检查下标上界 */")
    elif "逻辑错误" in err_labels:
        lines.append("    int *ptr = &count;")
        lines.append("    total = *ptr - 1;  /* 待修正：边界条件少算一项 */")
    elif is_final:
        lines.append("    int *ptr = &count;")
        lines.append("    if (ptr != NULL && count > 0) { total += *ptr; }")

    for c_i in range(max(0, n_comments - 1)):
        lines.append(f"    // step {c_i + 1}: process {kp} element")
    body_lines = max(4, func_len_target - 8)
    for b_i in range(body_lines):
        if b_i % 5 == 0:
            lines.append(f"    if (count > {b_i + 2}) {{ total += count; }}")
        elif b_i % 7 == 0:
            lines.append("    for (int idx = 0; idx < 3; idx++) { total += idx; }")
        else:
            lines.append("    total = total + 1;")
    lines.append("    return total;")
    lines.append("}")
    lines.append("")
    lines.append("int main(void) {")
    lines.append("    int input_n = 5;")
    lines.append('    printf("%d\\n", solve(input_n));')
    lines.append("    return 0;")
    lines.append("}")
    return "\n".join(lines)


def _load_course_sample(conn: sqlite3.Connection, course_id: str) -> Dict[str, int]:
    """Generate deterministic 6-week sample records for a specific course (40 records for 8-KP courses)."""
    ctx = get_course_context(conn, course_id)
    kps = ctx["knowledge_points"]
    if not kps:
        return {"inserted": 0, "total_target": 0}

    seed = SAMPLE_SEED if course_id == DEFAULT_COURSE_ID else (SAMPLE_SEED + sum(ord(ch) for ch in course_id))
    rng = random.Random(seed)
    ptr_kps = set(ctx.get("pointer_kps") or [])

    # Clear previous sample records belonging to THIS course only
    conn.execute(
        """
        DELETE FROM session
        WHERE is_sample = 1
          AND question_id IN (SELECT id FROM question WHERE COALESCE(course_id, 'data_structures') = ?)
        """,
        (course_id,),
    )
    real_cnt = conn.execute(
        """
        SELECT COUNT(*) FROM session s
        LEFT JOIN question q ON q.id = s.question_id
        WHERE s.is_sample = 0 AND COALESCE(q.course_id, 'data_structures') = ?
        """,
        (course_id,),
    ).fetchone()[0]
    if real_cnt == 0:
        conn.execute(
            "DELETE FROM snapshot WHERE COALESCE(course_id, 'data_structures') = ?",
            (course_id,),
        )

    q_rows = conn.execute(
        "SELECT id, title, knowledge_point, difficulty FROM question WHERE COALESCE(course_id, 'data_structures') = ? ORDER BY id ASC",
        (course_id,),
    ).fetchall()
    q_by_kp: Dict[str, List[Dict]] = {kp: [] for kp in kps}
    for r in q_rows:
        kp = r["knowledge_point"]
        if kp in q_by_kp:
            q_by_kp[kp].append(dict(r))

    per_kp = 5
    total_slots = len(kps) * per_kp
    diff_pool = (
        [1] * max(1, int(total_slots * 0.2))
        + [2] * max(1, int(total_slots * 0.2))
        + [3] * max(1, int(total_slots * 0.35))
        + [4] * max(1, int(total_slots * 0.15))
        + [5] * max(1, total_slots)
    )[:total_slots]
    rng.shuffle(diff_pool)

    # Spread slots evenly across 6 weeks
    week_slots: List[int] = [i % 6 for i in range(total_slots)]
    rng.shuffle(week_slots)

    records_plan = []
    slot_idx = 0
    for kp_idx, kp in enumerate(kps):
        kp_weeks = sorted([week_slots[slot_idx + j] for j in range(per_kp)])
        slot_idx += per_kp
        kp_qs = q_by_kp.get(kp) or []
        for j in range(per_kp):
            target_diff = diff_pool[kp_idx * per_kp + j]
            chosen_q = None
            if kp_qs:
                chosen_q = kp_qs[j % len(kp_qs)]
            records_plan.append(
                {
                    "kp": kp,
                    "kp_slot": j,
                    "week": kp_weeks[j],
                    "difficulty": chosen_q["difficulty"] if chosen_q else target_diff,
                    "question": chosen_q,
                }
            )

    records_plan.sort(key=lambda r: (r["week"], rng.random()))

    now = datetime.now(TZ_CN).replace(minute=0, second=0, microsecond=0)
    curr_monday = (now - timedelta(days=now.weekday())).replace(hour=9)
    start_monday = curr_monday - timedelta(weeks=5)

    # Select half of KPs for clear positive marginal log relationship
    marginal_kps = {kps[i] for i in range(0, len(kps), 2)}
    marginal_profiles = [
        (7.0, 0.25),
        (13.0, 0.50),
        (20.0, 0.75),
        (29.0, 0.90),
        (40.0, 1.00),
    ]
    rushed_kps = {kps[min(3, len(kps) - 1)], kps[min(5, len(kps) - 1)]}

    inserted = 0
    for idx, item in enumerate(records_plan):
        wk = item["week"]
        progress = wk / 5.0
        kp = item["kp"]
        kp_slot = item["kp_slot"]
        q = item["question"]

        perturb = lambda v: v * rng.uniform(0.85, 1.15)

        if kp in marginal_kps:
            base_min, base_pass = marginal_profiles[kp_slot % len(marginal_profiles)]
            dur_min = max(4.0, perturb(base_min * (1.08 - 0.14 * progress)))
            pass_rate = clamp(perturb(base_pass * (0.92 + 0.14 * progress)), 0.0, 1.0)
            if pass_rate > 0.93:
                pass_rate = 1.0
        else:
            base_pass = 0.45 + (0.82 - 0.45) * progress
            base_min = 38.0 - (38.0 - 22.0) * progress
            dur_min = max(5.0, perturb(base_min))
            pass_rate = clamp(perturb(base_pass), 0.0, 1.0)
            if pass_rate > 0.88:
                pass_rate = 1.0

        if kp in ptr_kps and kp_slot == 0:
            dur_min = round(rng.uniform(58.0, 74.0), 1)
            pass_rate = round(rng.uniform(0.2, 0.4), 2)

        if kp in rushed_kps and kp_slot == 1:
            dur_min = round(rng.uniform(6.0, 9.5), 1)
            pass_rate = round(rng.uniform(0.2, 0.4), 2)

        duration_s = int(round(dur_min * 60))
        base_err = 3.2 - (3.2 - 0.9) * progress
        total_errors = max(0, int(round(perturb(base_err))))
        if pass_rate < 0.5:
            total_errors = max(total_errors, 3)

        submit_count = max(1, min(7, 1 + (total_errors // 2) + (1 if pass_rate < 1.0 else 0)))
        consulted = 1 if (pass_rate < 0.7 or dur_min > 32) and rng.random() < 0.65 else 0

        day_offset = rng.randint(0, 5 if wk < 5 else min(now.weekday(), 5))
        hour_offset = rng.randint(9, 21)
        start_dt = start_monday + timedelta(weeks=wk, days=day_offset, hours=hour_offset - 9, minutes=rng.randint(0, 50))
        if start_dt > now:
            start_dt = now - timedelta(hours=rng.randint(1, 5))
        end_dt = start_dt + timedelta(seconds=duration_s)

        cur = conn.execute(
            """
            INSERT INTO session(
              question_id, start_ts, end_ts, duration_s, submit_count,
              consulted, best_pass_rate, total_errors, abandoned, is_sample
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1)
            """,
            (
                q["id"] if q else None,
                start_dt.isoformat(timespec="seconds"),
                end_dt.isoformat(timespec="seconds"),
                duration_s,
                submit_count,
                consulted,
                round(pass_rate, 4),
                total_errors,
            ),
        )
        sid = cur.lastrowid
        inserted += 1

        remaining_errors = total_errors
        prev_ts = start_dt
        total_cases = 5
        for seq in range(1, submit_count + 1):
            is_last = seq == submit_count
            frac = seq / submit_count
            cv_dt = start_dt + timedelta(seconds=max(30, int(duration_s * frac)))
            gap_s = max(15, int((cv_dt - prev_ts).total_seconds()))
            prev_ts = cv_dt

            if is_last and pass_rate > 0:
                compile_ok = 1
                err_cnt = 0 if pass_rate >= 0.9999 else 1
                err_labels = [] if pass_rate >= 0.9999 else ["逻辑错误"]
                pass_cases = int(round(pass_rate * total_cases))
            else:
                if remaining_errors > 0:
                    compile_ok = 0
                    take = max(1, remaining_errors // max(1, submit_count - seq + 1))
                    remaining_errors = max(0, remaining_errors - take)
                    err_cnt = take
                    err_labels = []
                    for _ in range(take):
                        if kp in ptr_kps:
                            err_labels.append(
                                rng.choices(
                                    ["类型不匹配", "指针与内存", "语法错误", "未声明标识符"],
                                    weights=[0.48, 0.24, 0.18, 0.10],
                                )[0]
                            )
                        else:
                            err_labels.append(
                                rng.choices(
                                    ["语法错误", "数组与越界", "未声明标识符", "类型不匹配", "逻辑错误"],
                                    weights=[0.35, 0.25, 0.18, 0.12, 0.10],
                                )[0]
                            )
                    pass_cases = 0
                else:
                    compile_ok = 1
                    err_cnt = 0 if pass_rate >= 0.9999 else 1
                    err_labels = [] if pass_rate >= 0.9999 else ["逻辑错误"]
                    pass_cases = int(round(pass_rate * total_cases * (0.7 if not is_last else 1.0)))

            cr_target = 0.03 + 0.07 * progress
            fl_target = int(round(36 - 10 * progress))
            code_str = _synth_c_code(
                q["title"] if q else kp,
                kp,
                cr_target,
                fl_target,
                rng,
                seq=seq,
                total_seq=submit_count,
                err_labels=err_labels,
            )
            st = analyze_code(code_str)

            conn.execute(
                """
                INSERT INTO code_version(
                  session_id, seq, ts, content, lines, comment_lines,
                  compile_ok, error_count, error_types, pass_cases, total_cases, gap_s
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    sid,
                    seq,
                    cv_dt.isoformat(timespec="seconds"),
                    code_str,
                    st["lines"],
                    st["comment_lines"],
                    compile_ok,
                    err_cnt,
                    json.dumps(err_labels, ensure_ascii=False),
                    pass_cases,
                    total_cases,
                    gap_s,
                ),
            )

    # Create weekly immutable snapshots across the 6 weeks for this course
    course_sessions = load_enriched_sessions(conn, course_id=course_id)
    for wk in range(6):
        wk_mon = start_monday + timedelta(weeks=wk)
        wk_sun = wk_mon + timedelta(days=6, hours=23, minutes=59)
        prefix = [s for s in course_sessions if s["dt"] and s["dt"] <= wk_sun]
        if len(prefix) >= 5:
            p_start = wk_mon.strftime("%Y-%m-%d")
            p_end = wk_sun.strftime("%Y-%m-%d")
            exists = conn.execute(
                "SELECT id FROM snapshot WHERE period_start = ? AND COALESCE(course_id, 'data_structures') = ? LIMIT 1",
                (p_start, course_id),
            ).fetchone()
            if not exists:
                create_snapshot(
                    conn,
                    prefix,
                    period_start=p_start,
                    period_end=p_end,
                    created_ts=wk_sun.isoformat(timespec="seconds"),
                    course_id=course_id,
                )

    return {"inserted": inserted, "total_target": total_slots}


def load_sample_data(conn: sqlite3.Connection, course_id: str = DEFAULT_COURSE_ID) -> Dict[str, int]:
    """Generate deterministic sample data for the requested course (or all built-in courses)."""
    if course_id == ALL_COURSES_ID:
        total_ins = 0
        for c in list_courses(conn):
            if c["question_count"] > 0:
                res = _load_course_sample(conn, c["id"])
                total_ins += res["inserted"]
        return {"inserted": total_ins, "total_target": total_ins}
    return _load_course_sample(conn, course_id or DEFAULT_COURSE_ID)
