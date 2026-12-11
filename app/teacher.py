"""Stateless Teacher/TA multi-student anonymous class aggregation (v1.1)."""
import random
from collections import Counter, defaultdict
from statistics import median
from typing import Any, Dict, List

from app.config import (
    ERROR_LABELS,
    POINTER_KNOWLEDGE_POINTS,
    SAMPLE_SEED,
    SUPPORTED_KNOWLEDGE_POINTS,
)
from app.metrics import clamp

TEACHING_ADVICE_BY_ERROR: Dict[str, str] = {
    "语法错误": "课前 5 分钟梳理分号、括号配对与声明语句常见语法雷区",
    "类型不匹配": "重点板书指针类型、取地址(&)与解引用(*)及隐式转换案例",
    "未声明标识符": "强调头文件包含顺序、函数前置声明与变量作用域",
    "指针与内存": "画图演示空指针判空、动态分配 malloc/free 与断链保护",
    "数组与越界": "通过边界追踪表讲解 0-indexed 下标上界与循环终止条件",
    "头文件与链接": "统一演示标准库头文件对应函数表与函数签名一致性",
    "逻辑错误": "带练边界用例构造法（空输入、单元素、极值）与手动画表调试",
    "运行期错误": "提醒除零检查、递归终止条件与死循环排查方法",
}


def aggregate_class_bundles(
    bundles: List[Dict[str, Any]],
    is_sample: bool = False,
    course_ctx: Dict[str, Any] = None,
) -> Dict[str, Any]:
    """Aggregate multiple anonymous student JSON exports without touching local DB."""
    if not bundles:
        raise ValueError("请至少提供 1 份学生导出的 JSON 数据")

    allowed_kps = (
        course_ctx["knowledge_points"] if course_ctx else SUPPORTED_KNOWLEDGE_POINTS
    )
    allowed_kp_set = set(allowed_kps)

    all_points: List[Dict[str, Any]] = []
    student_summaries: List[Dict[str, Any]] = []
    error_counter: Counter = Counter()
    kp_error_matrix: Dict[str, Counter] = defaultdict(Counter)

    for idx, b in enumerate(bundles, start=1):
        label = str(b.get("student_label") or f"匿名学生 S{idx:02d}")
        sess_list = b.get("sessions")
        if not isinstance(sess_list, list):
            raise ValueError(f"第 {idx} 份文件（{label}）缺少 sessions 数组")

        valid_times: List[float] = []
        valid_pass: List[float] = []
        stu_errs: Counter = Counter()

        for s in sess_list:
            if not isinstance(s, dict):
                continue
            kp = str(s.get("knowledge_point") or allowed_kps[0])
            if kp not in allowed_kp_set:
                # Accept custom/cross-course KPs dynamically if uploaded
                allowed_kp_set.add(kp)
                allowed_kps = list(allowed_kps) + [kp]
            dur_s = int(s.get("duration_s") or 0)
            if dur_s <= 0:
                continue
            t_min = round(dur_s / 60.0, 1)
            pr = clamp(float(s.get("best_pass_rate") or 0.0), 0.0, 1.0)
            diff = int(s.get("difficulty") or 3)
            sub_cnt = int(s.get("submit_count") or 1)
            title = str(s.get("question_title") or kp)
            errs = s.get("error_types") if isinstance(s.get("error_types"), list) else []

            valid_times.append(t_min)
            valid_pass.append(pr)
            for e in errs:
                es = str(e)
                if es in ERROR_LABELS:
                    error_counter[es] += 1
                    kp_error_matrix[kp][es] += 1
                    stu_errs[es] += 1

            all_points.append(
                {
                    "student_label": label,
                    "question_title": title,
                    "knowledge_point": kp,
                    "difficulty": diff,
                    "time_min": t_min,
                    "pass_rate": round(pr, 4),
                    "submit_count": sub_cnt,
                }
            )

        if valid_times:
            top_err = stu_errs.most_common(1)[0][0] if stu_errs else "无明显高频错因"
            student_summaries.append(
                {
                    "student_label": label,
                    "session_count": len(valid_times),
                    "avg_time_min": round(sum(valid_times) / len(valid_times), 1),
                    "avg_pass_rate": round(sum(valid_pass) / len(valid_pass), 3),
                    "top_error": top_err,
                    "stuck_count": 0,
                    "stuck_ratio": 0.0,
                    "risk_level": "正常",
                }
            )

    if not all_points:
        raise ValueError("导入的文件中没有有效作答记录（耗时须大于 0）")

    med_t = round(float(median([p["time_min"] for p in all_points])), 2)
    med_p = round(float(median([p["pass_rate"] for p in all_points])), 4)
    max_t = round(max(p["time_min"] for p in all_points) * 1.1, 1)

    quad_counts = {"高效区": 0, "深耕区": 0, "卡点区": 0, "敷衍区": 0}
    stu_stuck: Counter = Counter()
    kp_points: Dict[str, List[Dict[str, Any]]] = defaultdict(list)

    for p in all_points:
        if p["time_min"] <= med_t and p["pass_rate"] >= med_p:
            q = "高效区"
        elif p["time_min"] > med_t and p["pass_rate"] >= med_p:
            q = "深耕区"
        elif p["time_min"] > med_t and p["pass_rate"] < med_p:
            q = "卡点区"
            stu_stuck[p["student_label"]] += 1
        else:
            q = "敷衍区"
        p["quadrant"] = q
        quad_counts[q] += 1
        kp_points[p["knowledge_point"]].append(p)

    # Update student stuck ratios & risk levels
    for stu in student_summaries:
        sc = stu_stuck[stu["student_label"]]
        sr = sc / max(1, stu["session_count"])
        stu["stuck_count"] = sc
        stu["stuck_ratio"] = round(sr, 3)
        if sr >= 0.4 or stu["avg_pass_rate"] < 0.55:
            stu["risk_level"] = "重点关注"
        elif sr >= 0.25 or stu["avg_pass_rate"] < 0.72:
            stu["risk_level"] = "建议跟进"
        else:
            stu["risk_level"] = "节奏良好"

    student_summaries.sort(key=lambda x: (-x["stuck_ratio"], x["avg_pass_rate"]))

    # Class KP bottleneck ranking
    kp_ranking: List[Dict[str, Any]] = []
    for kp in allowed_kps:
        pts = kp_points.get(kp, [])
        if not pts:
            continue
        stuck_n = sum(1 for x in pts if x["quadrant"] == "卡点区")
        avg_t = sum(x["time_min"] for x in pts) / len(pts)
        avg_p = sum(x["pass_rate"] for x in pts) / len(pts)
        top_e = kp_error_matrix[kp].most_common(1)[0][0] if kp_error_matrix[kp] else "—"
        kp_ranking.append(
            {
                "knowledge_point": kp,
                "total_attempts": len(pts),
                "stuck_count": stuck_n,
                "stuck_ratio": round(stuck_n / len(pts), 3),
                "avg_time_min": round(avg_t, 1),
                "avg_pass_rate": round(avg_p, 3),
                "top_error": top_e,
            }
        )
    kp_ranking.sort(key=lambda x: (-x["stuck_ratio"], -x["avg_time_min"]))

    # Top 5 common class errors with teaching advice
    total_err_cnt = sum(error_counter.values())
    top_errors = []
    for lb, cnt in error_counter.most_common(5):
        top_errors.append(
            {
                "label": lb,
                "count": cnt,
                "share": round(cnt / total_err_cnt, 3) if total_err_cnt > 0 else 0.0,
                "teaching_tip": TEACHING_ADVICE_BY_ERROR.get(lb, "结合典型错例开展课堂复盘"),
            }
        )

    return {
        "is_sample_class": is_sample,
        "summary": {
            "student_count": len(student_summaries),
            "total_sessions": len(all_points),
            "avg_pass_rate": round(sum(p["pass_rate"] for p in all_points) / len(all_points), 3),
            "median_time_min": med_t,
            "median_pass_rate": med_p,
            "max_time_min": max_t,
            "stuck_total": quad_counts["卡点区"],
            "alert_students": sum(1 for s in student_summaries if s["risk_level"] == "重点关注"),
        },
        "quadrant_counts": quad_counts,
        "points": all_points,
        "kp_ranking": kp_ranking,
        "top_errors": top_errors,
        "students": student_summaries,
    }


def generate_sample_class_bundles(course_ctx: Dict[str, Any] = None) -> Dict[str, Any]:
    """Generate 12 deterministic anonymous students (S01–S12) for active course."""
    kps = (course_ctx["knowledge_points"] if course_ctx else SUPPORTED_KNOWLEDGE_POINTS)[:8]
    ptr_kps = set(course_ctx.get("pointer_kps") or []) if course_ctx else POINTER_KNOWLEDGE_POINTS
    cid = course_ctx["id"] if course_ctx else "data_structures"
    rng = random.Random(SAMPLE_SEED + 110 + sum(ord(ch) for ch in cid))
    archetypes = [
        ("高效稳定型", 0.90, 16.0, 1),
        ("高效稳定型", 0.88, 18.0, 1),
        ("高效稳定型", 0.85, 20.0, 2),
        ("深耕进取型", 0.82, 30.0, 3),
        ("深耕进取型", 0.78, 33.0, 3),
        ("深耕进取型", 0.75, 31.0, 3),
        ("深耕进取型", 0.72, 28.0, 2),
        ("指针卡点型", 0.46, 46.0, 5),
        ("指针卡点型", 0.42, 52.0, 5),
        ("指针卡点型", 0.50, 44.0, 4),
        ("敷衍快做型", 0.48, 10.0, 2),
        ("敷衍快做型", 0.52, 11.5, 2),
    ]

    bundles: List[Dict[str, Any]] = []
    for idx, (arch, base_p, base_t, base_sub) in enumerate(archetypes, start=1):
        sessions = []
        for kp in kps:
            for k_i in range(2):
                is_ptr = kp in ptr_kps
                p_adj = base_p - (0.14 if is_ptr and arch == "指针卡点型" else (0.05 if is_ptr else 0.0))
                t_adj = base_t * (1.28 if is_ptr and arch == "指针卡点型" else (1.12 if is_ptr else 0.95))

                pr = clamp(p_adj * rng.uniform(0.82, 1.15), 0.1, 1.0)
                if pr > 0.92:
                    pr = 1.0
                t_min = max(4.0, t_adj * rng.uniform(0.82, 1.22))
                errs = []
                if pr < 1.0 or rng.random() < 0.55:
                    n_e = rng.randint(1, 3 if arch == "指针卡点型" else 2)
                    for _ in range(n_e):
                        if is_ptr:
                            errs.append(
                                rng.choices(
                                    ["类型不匹配", "指针与内存", "逻辑错误", "语法错误"],
                                    weights=[0.42, 0.28, 0.18, 0.12],
                                )[0]
                            )
                        else:
                            errs.append(
                                rng.choices(
                                    ["语法错误", "逻辑错误", "数组与越界", "未声明标识符"],
                                    weights=[0.32, 0.30, 0.22, 0.16],
                                )[0]
                            )

                sessions.append(
                    {
                        "question_title": f"{kp}典型题 #{k_i + 1}",
                        "knowledge_point": kp,
                        "difficulty": rng.randint(2, 5 if is_ptr else 4),
                        "start_ts": f"2026-12-0{rng.randint(1,9)}T10:00:00+08:00",
                        "duration_s": int(round(t_min * 60)),
                        "submit_count": max(1, base_sub + rng.randint(-1, 1)),
                        "consulted": 1 if pr < 0.6 else 0,
                        "best_pass_rate": round(pr, 4),
                        "error_types": errs,
                    }
                )
        bundles.append({"student_label": f"匿名学生 S{idx:02d}", "sessions": sessions})

    return aggregate_class_bundles(bundles, is_sample=True, course_ctx=course_ctx)
