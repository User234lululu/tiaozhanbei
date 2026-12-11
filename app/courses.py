"""Multi-course registry, course-pack import/export, and course context resolver (v1.2)."""
import json
import re
import sqlite3
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from app.config import (
    ALL_COURSES_ID,
    DEFAULT_COURSE_ID,
    KP_COLOR_POOL,
    KP_PREREQUISITES,
    POINTER_KNOWLEDGE_POINTS,
    SUPPORTED_KNOWLEDGE_POINTS,
)

TZ_CN = timezone(timedelta(hours=8))


def _now_iso() -> str:
    return datetime.now(TZ_CN).isoformat(timespec="seconds")


def assign_kp_colors(kps: List[str]) -> Dict[str, str]:
    return {kp: KP_COLOR_POOL[i % len(KP_COLOR_POOL)] for i, kp in enumerate(kps)}


def _slugify_course_id(name: str) -> str:
    ascii_part = re.sub(r"[^a-zA-Z0-9]+", "_", name).strip("_").lower()
    if ascii_part and len(ascii_part) >= 3:
        return ascii_part[:28]
    return f"course_{int(datetime.now(TZ_CN).timestamp())}"


def _row_to_course(row: sqlite3.Row) -> Dict[str, Any]:
    kps = json.loads(row["knowledge_points_json"] or "[]")
    prereqs = json.loads(row["prerequisites_json"] or "{}")
    ptr_kps = json.loads(row["pointer_kps_json"] or "[]")
    kp_colors = json.loads(row["kp_colors_json"] or "{}")
    if not kp_colors:
        kp_colors = assign_kp_colors(kps)
    return {
        "id": row["id"],
        "name": row["name"],
        "description": row["description"] or "",
        "knowledge_points": kps,
        "prerequisites": prereqs,
        "pointer_kps": ptr_kps,
        "kp_colors": kp_colors,
        "is_builtin": bool(row["is_builtin"]),
        "created_ts": row["created_ts"],
    }


def list_courses(conn: sqlite3.Connection) -> List[Dict[str, Any]]:
    """List all courses with question & valid session counts."""
    rows = conn.execute(
        "SELECT * FROM course ORDER BY is_builtin DESC, rowid ASC"
    ).fetchall()
    q_counts = {
        r["course_id"]: int(r["cnt"])
        for r in conn.execute(
            "SELECT COALESCE(course_id, 'data_structures') AS course_id, COUNT(*) AS cnt FROM question GROUP BY COALESCE(course_id, 'data_structures')"
        ).fetchall()
    }
    s_counts = {
        r["course_id"]: int(r["cnt"])
        for r in conn.execute(
            """
            SELECT COALESCE(q.course_id, 'data_structures') AS course_id, COUNT(*) AS cnt
            FROM session s
            LEFT JOIN question q ON q.id = s.question_id
            WHERE COALESCE(s.abandoned, 0) = 0
            GROUP BY COALESCE(q.course_id, 'data_structures')
            """
        ).fetchall()
    }

    out = []
    for r in rows:
        c = _row_to_course(r)
        c["question_count"] = q_counts.get(c["id"], 0)
        c["session_count"] = s_counts.get(c["id"], 0)
        out.append(c)
    return out


def get_course_context(conn: sqlite3.Connection, course_id: Optional[str] = None) -> Dict[str, Any]:
    """Resolve active course context; supports specific course_id or 'all' cross-course view."""
    cid = (course_id or DEFAULT_COURSE_ID).strip() or DEFAULT_COURSE_ID

    if cid == ALL_COURSES_ID:
        all_c = list_courses(conn)
        kps: List[str] = []
        prereqs: Dict[str, List[str]] = {}
        ptr_kps: List[str] = []
        colors: Dict[str, str] = {}
        for c in all_c:
            for kp in c["knowledge_points"]:
                if kp not in kps:
                    kps.append(kp)
            for k, ps in c["prerequisites"].items():
                prereqs[k] = list(dict.fromkeys(prereqs.get(k, []) + ps))
            for pk in c["pointer_kps"]:
                if pk not in ptr_kps:
                    ptr_kps.append(pk)
            for k, col in c["kp_colors"].items():
                colors.setdefault(k, col)
        return {
            "id": ALL_COURSES_ID,
            "name": "全部课程综合",
            "description": "跨课程综合编程能力与投入产出画像",
            "knowledge_points": kps,
            "prerequisites": prereqs,
            "pointer_kps": ptr_kps,
            "kp_colors": colors,
            "is_builtin": True,
            "is_all": True,
        }

    row = conn.execute("SELECT * FROM course WHERE id = ?", (cid,)).fetchone()
    if row:
        ctx = _row_to_course(row)
        ctx["is_all"] = False
        return ctx

    # Fallback to default data_structures
    row = conn.execute("SELECT * FROM course WHERE id = ?", (DEFAULT_COURSE_ID,)).fetchone()
    if row:
        ctx = _row_to_course(row)
        ctx["is_all"] = False
        return ctx

    return {
        "id": DEFAULT_COURSE_ID,
        "name": "数据结构",
        "description": "软件学院《数据结构》课程（C11）",
        "knowledge_points": list(SUPPORTED_KNOWLEDGE_POINTS),
        "prerequisites": dict(KP_PREREQUISITES),
        "pointer_kps": list(POINTER_KNOWLEDGE_POINTS),
        "kp_colors": assign_kp_colors(SUPPORTED_KNOWLEDGE_POINTS),
        "is_builtin": True,
        "is_all": False,
    }


def create_custom_course(
    conn: sqlite3.Connection,
    name: str,
    description: str,
    knowledge_points: List[str],
    prerequisites: Optional[Dict[str, List[str]]] = None,
    pointer_kps: Optional[List[str]] = None,
    course_id: Optional[str] = None,
) -> Dict[str, Any]:
    clean_name = (name or "").strip()
    if not clean_name:
        raise ValueError("课程名称不能为空")

    kps = []
    for kp in knowledge_points or []:
        s = str(kp).strip()
        if s and s not in kps:
            kps.append(s)
    if len(kps) < 2:
        raise ValueError("课程至少需要 2 个知识点")
    if len(kps) > 16:
        raise ValueError("单门课程最多支持 16 个知识点")

    kp_set = set(kps)
    clean_prereqs: Dict[str, List[str]] = {kp: [] for kp in kps}
    for target, src_list in (prerequisites or {}).items():
        if target in kp_set and isinstance(src_list, list):
            clean_prereqs[target] = [
                str(s).strip() for s in src_list if str(s).strip() in kp_set and str(s).strip() != target
            ]

    clean_ptrs = [str(p).strip() for p in (pointer_kps or []) if str(p).strip() in kp_set]

    base_id = (course_id or _slugify_course_id(clean_name)).strip()
    if not re.match(r"^[a-zA-Z0-9_-]{2,40}$", base_id) or base_id == ALL_COURSES_ID:
        base_id = _slugify_course_id(clean_name)

    cid = base_id
    suffix = 2
    while conn.execute("SELECT 1 FROM course WHERE id = ?", (cid,)).fetchone():
        cid = f"{base_id}_{suffix}"
        suffix += 1

    colors = assign_kp_colors(kps)
    ts = _now_iso()
    conn.execute(
        """
        INSERT INTO course(id, name, description, knowledge_points_json, prerequisites_json, pointer_kps_json, kp_colors_json, is_builtin, created_ts)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
        """,
        (
            cid,
            clean_name,
            (description or "").strip(),
            json.dumps(kps, ensure_ascii=False),
            json.dumps(clean_prereqs, ensure_ascii=False),
            json.dumps(clean_ptrs, ensure_ascii=False),
            json.dumps(colors, ensure_ascii=False),
            ts,
        ),
    )
    return get_course_context(conn, cid)


def export_course_pack(conn: sqlite3.Connection, course_id: str) -> Dict[str, Any]:
    row = conn.execute("SELECT * FROM course WHERE id = ?", (course_id,)).fetchone()
    if not row:
        raise ValueError("课程不存在")
    course = _row_to_course(row)

    q_rows = conn.execute(
        "SELECT * FROM question WHERE COALESCE(course_id, 'data_structures') = ? ORDER BY id ASC",
        (course_id,),
    ).fetchall()
    tc_rows = conn.execute("SELECT * FROM testcase ORDER BY question_id ASC, seq ASC").fetchall()
    tc_map: Dict[int, List[Dict[str, str]]] = {}
    for tc in tc_rows:
        tc_map.setdefault(tc["question_id"], []).append(
            {"input": tc["input"] or "", "expected": tc["expected"] or ""}
        )

    questions = []
    for q in q_rows:
        questions.append(
            {
                "title": q["title"],
                "statement": q["statement"] or "",
                "knowledge_point": q["knowledge_point"],
                "difficulty": int(q["difficulty"] or 2),
                "reference_code": q["reference_code"] or "",
                "time_limit_min": int(q["time_limit_min"] or 30),
                "source_note": q["source_note"] or "课程包导入",
                "testcases": tc_map.get(q["id"], []),
            }
        )

    return {
        "version": 1,
        "exported_at": _now_iso(),
        "course": {
            "id": course["id"],
            "name": course["name"],
            "description": course["description"],
            "knowledge_points": course["knowledge_points"],
            "prerequisites": course["prerequisites"],
            "pointer_kps": course["pointer_kps"],
        },
        "questions": questions,
    }


def import_course_pack(conn: sqlite3.Connection, payload: Dict[str, Any]) -> Dict[str, Any]:
    """Atomically validate & import a Course Pack JSON (course metadata + questions + testcases)."""
    if not isinstance(payload, dict) or not isinstance(payload.get("course"), dict):
        raise ValueError("课程包 JSON 格式无效：缺少 course 对象")
    c_obj = payload["course"]
    name = str(c_obj.get("name") or "").strip()
    kps = c_obj.get("knowledge_points")
    if not name or not isinstance(kps, list) or len(kps) < 2:
        raise ValueError("课程包 course.name 不能为空且至少包含 2 个 knowledge_points")

    questions_raw = payload.get("questions") or []
    if not isinstance(questions_raw, list):
        raise ValueError("课程包 questions 须为数组")

    kp_set = {str(k).strip() for k in kps if str(k).strip()}
    validated_qs = []
    for idx, q in enumerate(questions_raw, start=1):
        if not isinstance(q, dict):
            raise ValueError(f"第 {idx} 道题不是有效对象")
        title = str(q.get("title") or "").strip()
        kp = str(q.get("knowledge_point") or "").strip()
        if not title:
            raise ValueError(f"第 {idx} 道题缺少 title")
        if kp not in kp_set:
            raise ValueError(f"第 {idx} 道题知识点「{kp}」不在课程 knowledge_points 列表中")
        diff = int(q.get("difficulty") or 2)
        if not (1 <= diff <= 5):
            raise ValueError(f"第 {idx} 道题 difficulty 须为 1–5")
        tcs = q.get("testcases") or []
        if not isinstance(tcs, list):
            raise ValueError(f"第 {idx} 道题 testcases 须为数组")
        validated_qs.append(
            {
                "title": title,
                "statement": str(q.get("statement") or ""),
                "knowledge_point": kp,
                "difficulty": diff,
                "reference_code": str(q.get("reference_code") or ""),
                "time_limit_min": max(5, int(q.get("time_limit_min") or 30)),
                "source_note": str(q.get("source_note") or "课程包导入"),
                "testcases": [
                    {"input": str(tc.get("input") or ""), "expected": str(tc.get("expected") or "")}
                    for tc in tcs
                    if isinstance(tc, dict)
                ],
            }
        )

    created = create_custom_course(
        conn,
        name=name,
        description=str(c_obj.get("description") or ""),
        knowledge_points=list(kps),
        prerequisites=c_obj.get("prerequisites") if isinstance(c_obj.get("prerequisites"), dict) else {},
        pointer_kps=c_obj.get("pointer_kps") if isinstance(c_obj.get("pointer_kps"), list) else [],
        course_id=str(c_obj.get("id") or "") if c_obj.get("id") else None,
    )

    cid = created["id"]
    for q in validated_qs:
        cur = conn.execute(
            """
            INSERT INTO question(title, statement, knowledge_point, difficulty, reference_code, time_limit_min, source_note, course_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                q["title"],
                q["statement"],
                q["knowledge_point"],
                q["difficulty"],
                q["reference_code"],
                q["time_limit_min"],
                q["source_note"],
                cid,
            ),
        )
        qid = cur.lastrowid
        for seq, tc in enumerate(q["testcases"], start=1):
            conn.execute(
                "INSERT INTO testcase(question_id, seq, input, expected) VALUES (?, ?, ?, ?)",
                (qid, seq, tc["input"], tc["expected"]),
            )

    return {"course": created, "imported_questions": len(validated_qs)}
