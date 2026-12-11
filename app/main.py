"""FastAPI entrypoint and all REST API routes for CodeTrail (§9.3 + v1.2 Multi-Course)."""
import json
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app.analysis import analyze_code
from app.compiler import compile_and_run, detect_gcc
from app.config import (
    ALL_COURSES_ID,
    CLOUD_MODE,
    DB_PATH,
    DEFAULT_COURSE_ID,
    ERROR_LABELS,
    PALETTE,
    PUBLIC_DEMO_MODE,
    RADAR_AXES,
    STATIC_DIR,
)
from app.courses import (
    create_custom_course,
    export_course_pack,
    get_course_context,
    import_course_pack,
    list_courses,
)
from app.db import db_session, init_db
from app.metrics import (
    TZ_CN,
    clamp,
    compute_all_kp_mastery,
    compute_error_matrix,
    compute_io_analysis,
    compute_kp_prerequisite_graph,
    compute_radar,
    compute_trajectory,
    compute_weak_knowledge_points,
    create_snapshot,
    ensure_weekly_snapshot,
    list_snapshots,
    load_enriched_sessions,
    now_iso,
)
from app.report import assemble_report
from app.rules import attach_blackhole_attributions, evaluate_rules
from app.sample_data import load_sample_data
from app.teacher import aggregate_class_bundles, generate_sample_class_bundles

app = FastAPI(title="码迹 CodeTrail", version="1.2")

# GZip compresses echarts.min.js (1MB -> ~320KB) and app.js (130KB -> ~28KB) for fast tunnel/browser loading
app.add_middleware(GZipMiddleware, minimum_size=500)


@app.middleware("http")
async def add_static_cache_headers(request: Request, call_next):
    response = await call_next(request)
    path = request.url.path
    if path == "/static/echarts.min.js":
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    elif path.startswith("/static/"):
        response.headers["Cache-Control"] = "public, max-age=86400"
    return response

# Ensure DB, migrations & built-in courses/questions exist at startup
init_db()


# ---------- Pydantic Schemas ----------

class TestcaseIn(BaseModel):
    input: str = ""
    expected: str = ""


class QuestionIn(BaseModel):
    title: str = Field(..., min_length=1)
    statement: str = ""
    knowledge_point: str
    difficulty: int = Field(2, ge=1, le=5)
    reference_code: str = ""
    time_limit_min: int = Field(30, ge=1, le=300)
    source_note: str = "教材习题改编"
    course_id: str = DEFAULT_COURSE_ID
    testcases: List[TestcaseIn] = Field(default_factory=list)


class CourseCreateIn(BaseModel):
    name: str = Field(..., min_length=1)
    description: str = ""
    knowledge_points: List[str]
    prerequisites: Dict[str, List[str]] = Field(default_factory=dict)
    pointer_kps: List[str] = Field(default_factory=list)


class CompileRequest(BaseModel):
    question_id: int
    code: str


class CodeVersionSubmit(BaseModel):
    seq: int
    ts: str
    content: str
    lines: int = 0
    comment_lines: int = 0
    compile_ok: int = 0
    error_count: int = 0
    error_types: List[str] = Field(default_factory=list)
    pass_cases: int = 0
    total_cases: int = 0
    gap_s: int = 0


class FinishSessionRequest(BaseModel):
    question_id: int
    start_ts: str
    end_ts: Optional[str] = None
    duration_s: int = Field(..., ge=0)
    consulted: int = Field(0, ge=0, le=1)
    abandoned: int = Field(0, ge=0, le=1)
    versions: List[CodeVersionSubmit] = Field(default_factory=list)


class ManualSessionRequest(BaseModel):
    question_id: int
    duration_min: float = Field(..., ge=0)
    pass_rate: float = Field(..., ge=0.0, le=1.0)
    submit_count: int = Field(1, ge=1)
    consulted: int = Field(0, ge=0, le=1)
    error_types: List[str] = Field(default_factory=list)
    start_ts: Optional[str] = None


class SessionUpdateRequest(BaseModel):
    duration_s: Optional[int] = Field(None, ge=0)
    best_pass_rate: Optional[float] = Field(None, ge=0.0, le=1.0)
    submit_count: Optional[int] = Field(None, ge=0)
    consulted: Optional[int] = Field(None, ge=0, le=1)
    total_errors: Optional[int] = Field(None, ge=0)


# ---------- Static & Root ----------

app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/")
def serve_index():
    return FileResponse(str(STATIC_DIR / "index.html"))


# ---------- System Status & Course Management (v1.2) ----------

@app.get("/api/status")
def get_status(course_id: str = DEFAULT_COURSE_ID):
    if PUBLIC_DEMO_MODE:
        gcc_info = {
            "available": False,
            "path": None,
            "version": "公开演示模式已禁用远程代码执行（保障主机安全）",
        }
        exposed_db_path = "data/codetrail.db（公开演示模式已隐藏本机绝对路径）"
    elif CLOUD_MODE:
        raw_gcc = detect_gcc()
        gcc_info = {
            "available": raw_gcc["available"],
            "path": "云端受限沙盒（gcc -std=c11）" if raw_gcc["available"] else None,
            "version": raw_gcc["version"],
        }
        exposed_db_path = "data/codetrail.db（云端持久化存储）"
    else:
        gcc_info = detect_gcc()
        exposed_db_path = str(DB_PATH)

    with db_session() as conn:
        ctx = get_course_context(conn, course_id)
        courses = list_courses(conn)
        if ctx["id"] == ALL_COURSES_ID:
            sample_cnt = conn.execute(
                "SELECT COUNT(*) FROM session WHERE is_sample = 1 AND COALESCE(abandoned,0) = 0"
            ).fetchone()[0]
            real_cnt = conn.execute(
                "SELECT COUNT(*) FROM session WHERE is_sample = 0 AND COALESCE(abandoned,0) = 0"
            ).fetchone()[0]
            q_cnt = conn.execute("SELECT COUNT(*) FROM question").fetchone()[0]
        else:
            sample_cnt = conn.execute(
                """
                SELECT COUNT(*) FROM session s
                LEFT JOIN question q ON q.id = s.question_id
                WHERE s.is_sample = 1 AND COALESCE(s.abandoned,0) = 0
                  AND COALESCE(q.course_id, 'data_structures') = ?
                """,
                (ctx["id"],),
            ).fetchone()[0]
            real_cnt = conn.execute(
                """
                SELECT COUNT(*) FROM session s
                LEFT JOIN question q ON q.id = s.question_id
                WHERE s.is_sample = 0 AND COALESCE(s.abandoned,0) = 0
                  AND COALESCE(q.course_id, 'data_structures') = ?
                """,
                (ctx["id"],),
            ).fetchone()[0]
            q_cnt = conn.execute(
                "SELECT COUNT(*) FROM question WHERE COALESCE(course_id, 'data_structures') = ?",
                (ctx["id"],),
            ).fetchone()[0]

    palette = dict(PALETTE)
    palette["kp_colors"] = ctx["kp_colors"]

    return {
        "gcc": gcc_info,
        "public_demo": PUBLIC_DEMO_MODE,
        "cloud_mode": CLOUD_MODE,
        "active_course": ctx,
        "courses": courses,
        "sample_count": sample_cnt,
        "real_count": real_cnt,
        "total_sessions": sample_cnt + real_cnt,
        "total_questions": q_cnt,
        "show_sample_badge": sample_cnt > 0 and real_cnt == 0,
        "db_path": exposed_db_path,
        "knowledge_points": ctx["knowledge_points"],
        "error_labels": ERROR_LABELS,
        "radar_axes": RADAR_AXES,
        "palette": palette,
    }


@app.get("/api/courses")
def api_list_courses():
    with db_session() as conn:
        return {"items": list_courses(conn)}


@app.post("/api/courses")
def api_create_course(payload: CourseCreateIn):
    with db_session() as conn:
        try:
            created = create_custom_course(
                conn,
                name=payload.name,
                description=payload.description,
                knowledge_points=payload.knowledge_points,
                prerequisites=payload.prerequisites,
                pointer_kps=payload.pointer_kps,
            )
            return {"course": created, "status": "created"}
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))


@app.delete("/api/courses/{course_id}")
def api_delete_course(course_id: str):
    if PUBLIC_DEMO_MODE or CLOUD_MODE:
        raise HTTPException(status_code=403, detail="公开/云端模式下不允许删除课程")
    with db_session() as conn:
        row = conn.execute("SELECT id, is_builtin FROM course WHERE id = ?", (course_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="课程不存在")
        if row["is_builtin"]:
            raise HTTPException(status_code=400, detail="内置核心课程不可删除")
        conn.execute(
            "UPDATE session SET question_id = NULL WHERE question_id IN (SELECT id FROM question WHERE course_id = ?)",
            (course_id,),
        )
        conn.execute("DELETE FROM question WHERE course_id = ?", (course_id,))
        conn.execute("DELETE FROM snapshot WHERE course_id = ?", (course_id,))
        conn.execute("DELETE FROM course WHERE id = ?", (course_id,))
        return {"status": "deleted"}


@app.get("/api/courses/{course_id}/export")
def api_export_course_pack(course_id: str):
    with db_session() as conn:
        try:
            pack = export_course_pack(conn, course_id)
            return JSONResponse(content=pack)
        except ValueError as e:
            raise HTTPException(status_code=404, detail=str(e))


@app.post("/api/courses/import")
def api_import_course_pack(payload: Dict[str, Any]):
    with db_session() as conn:
        try:
            res = import_course_pack(conn, payload)
            return {"status": "ok", **res}
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))


# ---------- Questions (P7 & P2) ----------

@app.get("/api/questions")
def list_questions(
    course_id: str = DEFAULT_COURSE_ID,
    knowledge_point: Optional[str] = None,
    difficulty: Optional[int] = None,
):
    with db_session() as conn:
        clauses = []
        params: List[Any] = []
        if course_id and course_id != ALL_COURSES_ID:
            clauses.append("COALESCE(course_id, 'data_structures') = ?")
            params.append(course_id)
        if knowledge_point:
            clauses.append("knowledge_point = ?")
            params.append(knowledge_point)
        if difficulty is not None:
            clauses.append("difficulty = ?")
            params.append(difficulty)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        rows = conn.execute(
            f"SELECT * FROM question {where} ORDER BY id ASC", params
        ).fetchall()
        tc_rows = conn.execute(
            "SELECT * FROM testcase ORDER BY question_id ASC, seq ASC"
        ).fetchall()
        tc_map: Dict[int, List[Dict[str, Any]]] = {}
        for tc in tc_rows:
            tc_map.setdefault(tc["question_id"], []).append(dict(tc))

        result = []
        for r in rows:
            item = dict(r)
            item["course_id"] = item.get("course_id") or DEFAULT_COURSE_ID
            item["testcases"] = tc_map.get(r["id"], [])
            result.append(item)
        return {"items": result, "total": len(result)}


@app.get("/api/questions/{qid}")
def get_question(qid: int):
    with db_session() as conn:
        row = conn.execute("SELECT * FROM question WHERE id = ?", (qid,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="题目不存在")
        tcs = [
            dict(r)
            for r in conn.execute(
                "SELECT * FROM testcase WHERE question_id = ? ORDER BY seq ASC", (qid,)
            ).fetchall()
        ]
        item = dict(row)
        item["testcases"] = tcs
        return item


@app.post("/api/questions")
def create_question(payload: QuestionIn):
    with db_session() as conn:
        cid = payload.course_id if payload.course_id and payload.course_id != ALL_COURSES_ID else DEFAULT_COURSE_ID
        ctx = get_course_context(conn, cid)
        if payload.knowledge_point not in ctx["knowledge_points"]:
            raise HTTPException(status_code=400, detail=f"知识点「{payload.knowledge_point}」不属于当前课程《{ctx['name']}》")
        cur = conn.execute(
            """
            INSERT INTO question(title, statement, knowledge_point, difficulty, reference_code, time_limit_min, source_note, course_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                payload.title.strip(),
                payload.statement,
                payload.knowledge_point,
                payload.difficulty,
                payload.reference_code,
                payload.time_limit_min,
                payload.source_note or "教材习题改编",
                ctx["id"],
            ),
        )
        qid = cur.lastrowid
        for idx, tc in enumerate(payload.testcases, start=1):
            conn.execute(
                "INSERT INTO testcase(question_id, seq, input, expected) VALUES (?, ?, ?, ?)",
                (qid, idx, tc.input, tc.expected),
            )
        return {"id": qid, "course_id": ctx["id"], "status": "created"}


@app.put("/api/questions/{qid}")
def update_question(qid: int, payload: QuestionIn):
    with db_session() as conn:
        existing = conn.execute("SELECT id, course_id FROM question WHERE id = ?", (qid,)).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="题目不存在")
        cid = payload.course_id if payload.course_id and payload.course_id != ALL_COURSES_ID else (existing["course_id"] or DEFAULT_COURSE_ID)
        ctx = get_course_context(conn, cid)
        if payload.knowledge_point not in ctx["knowledge_points"]:
            raise HTTPException(status_code=400, detail=f"知识点「{payload.knowledge_point}」不属于课程《{ctx['name']}》")
        conn.execute(
            """
            UPDATE question
            SET title=?, statement=?, knowledge_point=?, difficulty=?, reference_code=?, time_limit_min=?, source_note=?, course_id=?
            WHERE id=?
            """,
            (
                payload.title.strip(),
                payload.statement,
                payload.knowledge_point,
                payload.difficulty,
                payload.reference_code,
                payload.time_limit_min,
                payload.source_note or "教材习题改编",
                ctx["id"],
                qid,
            ),
        )
        conn.execute("DELETE FROM testcase WHERE question_id = ?", (qid,))
        for idx, tc in enumerate(payload.testcases, start=1):
            conn.execute(
                "INSERT INTO testcase(question_id, seq, input, expected) VALUES (?, ?, ?, ?)",
                (qid, idx, tc.input, tc.expected),
            )
        return {"id": qid, "status": "updated"}


@app.delete("/api/questions/{qid}")
def delete_question(qid: int):
    if PUBLIC_DEMO_MODE or CLOUD_MODE:
        raise HTTPException(status_code=403, detail="公开/云端模式下不允许删除内置题库题目")
    with db_session() as conn:
        exists = conn.execute("SELECT id FROM question WHERE id = ?", (qid,)).fetchone()
        if not exists:
            raise HTTPException(status_code=404, detail="题目不存在")
        conn.execute("UPDATE session SET question_id = NULL WHERE question_id = ?", (qid,))
        conn.execute("DELETE FROM question WHERE id = ?", (qid,))
        return {"status": "deleted"}


# ---------- Practice Compile & Finish (P2) ----------

@app.post("/api/practice/compile")
def practice_compile(payload: CompileRequest):
    if PUBLIC_DEMO_MODE:
        static_stats = analyze_code(payload.code)
        return {
            "gcc_available": False,
            "compile_ok": False,
            "compile_timeout": False,
            "errors": [
                {
                    "line": 1,
                    "severity": "error",
                    "label": "运行期错误",
                    "message": "当前为公网安全演示模式，已禁用远程编译执行。可体验右侧「打开手动补录」或本地双击 start.bat 运行完整 gcc 评测。",
                }
            ],
            "warnings": [],
            "error_count": 1,
            "error_types": ["运行期错误"],
            "pass_cases": 0,
            "total_cases": 0,
            "pass_rate": 0.0,
            "case_results": [],
            "static_stats": static_stats,
            "ts": now_iso(),
        }
    with db_session() as conn:
        q = conn.execute("SELECT id, title FROM question WHERE id = ?", (payload.question_id,)).fetchone()
        if not q:
            raise HTTPException(status_code=404, detail="题目不存在")
        tcs = [
            dict(r)
            for r in conn.execute(
                "SELECT seq, input, expected FROM testcase WHERE question_id = ? ORDER BY seq ASC",
                (payload.question_id,),
            ).fetchall()
        ]
    result = compile_and_run(payload.code, tcs)
    result["ts"] = now_iso()
    return result


@app.post("/api/sessions/finish")
def finish_session(payload: FinishSessionRequest):
    with db_session() as conn:
        q = conn.execute(
            "SELECT id, COALESCE(course_id, 'data_structures') AS course_id FROM question WHERE id = ?",
            (payload.question_id,),
        ).fetchone()
        if not q:
            raise HTTPException(status_code=404, detail="题目不存在")
        cid = q["course_id"]

        versions = payload.versions
        submit_count = len(versions)
        total_errors = sum(v.error_count for v in versions)
        best_pass_rate = 0.0
        for v in versions:
            if v.total_cases > 0:
                best_pass_rate = max(best_pass_rate, v.pass_cases / v.total_cases)
            elif v.compile_ok == 1:
                best_pass_rate = max(best_pass_rate, 1.0)
        best_pass_rate = clamp(round(best_pass_rate, 4), 0.0, 1.0)

        end_ts = payload.end_ts or now_iso()
        cur = conn.execute(
            """
            INSERT INTO session(
              question_id, start_ts, end_ts, duration_s, submit_count,
              consulted, best_pass_rate, total_errors, abandoned, is_sample
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
            """,
            (
                payload.question_id,
                payload.start_ts,
                end_ts,
                payload.duration_s,
                submit_count,
                payload.consulted,
                best_pass_rate,
                total_errors,
                payload.abandoned,
            ),
        )
        sid = cur.lastrowid

        for v in versions:
            st = analyze_code(v.content) if v.content else {"lines": v.lines, "comment_lines": v.comment_lines}
            conn.execute(
                """
                INSERT INTO code_version(
                  session_id, seq, ts, content, lines, comment_lines,
                  compile_ok, error_count, error_types, pass_cases, total_cases, gap_s
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    sid,
                    v.seq,
                    v.ts,
                    v.content,
                    st["lines"],
                    st["comment_lines"],
                    v.compile_ok,
                    v.error_count,
                    json.dumps(v.error_types, ensure_ascii=False),
                    v.pass_cases,
                    v.total_cases,
                    v.gap_s,
                ),
            )

        ctx = get_course_context(conn, cid)
        sessions = load_enriched_sessions(conn, course_id=cid)
        ensure_weekly_snapshot(conn, sessions, course_id=cid)
        evaluate_rules(conn, sessions, persist=True, course_ctx=ctx)
        return {"id": sid, "best_pass_rate": best_pass_rate, "status": "saved"}


@app.post("/api/sessions/manual")
def create_manual_session(payload: ManualSessionRequest):
    """S3 manual entry fallback (§3.1, TC01)."""
    with db_session() as conn:
        q = conn.execute(
            "SELECT id, COALESCE(course_id, 'data_structures') AS course_id FROM question WHERE id = ?",
            (payload.question_id,),
        ).fetchone()
        if not q:
            raise HTTPException(status_code=404, detail="题目不存在")
        cid = q["course_id"]

        duration_s = int(round(payload.duration_min * 60))
        start_ts = payload.start_ts or now_iso()
        try:
            start_dt = datetime.fromisoformat(start_ts.replace("Z", "+08:00"))
        except Exception:
            start_dt = datetime.now(TZ_CN)
            start_ts = start_dt.isoformat(timespec="seconds")
        end_ts = (start_dt + timedelta(seconds=duration_s)).isoformat(timespec="seconds")

        err_list = [e for e in payload.error_types if e in ERROR_LABELS]
        cur = conn.execute(
            """
            INSERT INTO session(
              question_id, start_ts, end_ts, duration_s, submit_count,
              consulted, best_pass_rate, total_errors, abandoned, is_sample
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0)
            """,
            (
                payload.question_id,
                start_ts,
                end_ts,
                duration_s,
                payload.submit_count,
                payload.consulted,
                clamp(round(payload.pass_rate, 4), 0.0, 1.0),
                len(err_list),
            ),
        )
        sid = cur.lastrowid

        if err_list or payload.submit_count > 0:
            conn.execute(
                """
                INSERT INTO code_version(
                  session_id, seq, ts, content, lines, comment_lines,
                  compile_ok, error_count, error_types, pass_cases, total_cases, gap_s
                ) VALUES (?, 1, ?, '', 0, 0, ?, ?, ?, ?, 5, ?)
                """,
                (
                    sid,
                    end_ts,
                    1 if payload.pass_rate > 0 else 0,
                    len(err_list),
                    json.dumps(err_list, ensure_ascii=False),
                    int(round(clamp(payload.pass_rate, 0.0, 1.0) * 5)),
                    duration_s,
                ),
            )

        ctx = get_course_context(conn, cid)
        sessions = load_enriched_sessions(conn, course_id=cid)
        ensure_weekly_snapshot(conn, sessions, course_id=cid)
        evaluate_rules(conn, sessions, persist=True, course_ctx=ctx)
        return {"id": sid, "status": "created"}


# ---------- Records Management (P3) & JSON Import/Export (§6.2) ----------

@app.get("/api/sessions")
def list_sessions(
    course_id: str = DEFAULT_COURSE_ID,
    knowledge_point: Optional[str] = None,
    difficulty: Optional[int] = None,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    only_sample: bool = False,
    sort_by: str = Query("start_ts", pattern="^(start_ts|duration_s|best_pass_rate)$"),
    sort_order: str = Query("desc", pattern="^(asc|desc)$"),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=200),
):
    with db_session() as conn:
        clauses = ["COALESCE(s.abandoned, 0) = 0"]
        params: List[Any] = []
        if course_id and course_id != ALL_COURSES_ID:
            clauses.append("COALESCE(q.course_id, 'data_structures') = ?")
            params.append(course_id)
        if knowledge_point:
            clauses.append("q.knowledge_point = ?")
            params.append(knowledge_point)
        if difficulty is not None:
            clauses.append("q.difficulty = ?")
            params.append(difficulty)
        if date_from:
            clauses.append("substr(s.start_ts, 1, 10) >= ?")
            params.append(date_from)
        if date_to:
            clauses.append("substr(s.start_ts, 1, 10) <= ?")
            params.append(date_to)
        if only_sample:
            clauses.append("s.is_sample = 1")

        where = f"WHERE {' AND '.join(clauses)}"
        sort_col = {
            "start_ts": "s.start_ts",
            "duration_s": "s.duration_s",
            "best_pass_rate": "s.best_pass_rate",
        }[sort_by]
        direction = "ASC" if sort_order == "asc" else "DESC"

        total = conn.execute(
            f"""
            SELECT COUNT(*) FROM session s
            LEFT JOIN question q ON q.id = s.question_id
            {where}
            """,
            params,
        ).fetchone()[0]

        offset = (page - 1) * page_size
        rows = conn.execute(
            f"""
            SELECT s.*, q.title AS question_title, q.knowledge_point, q.difficulty,
                   COALESCE(q.course_id, 'data_structures') AS course_id
            FROM session s
            LEFT JOIN question q ON q.id = s.question_id
            {where}
            ORDER BY {sort_col} {direction}, s.id DESC
            LIMIT ? OFFSET ?
            """,
            params + [page_size, offset],
        ).fetchall()

        items = []
        for r in rows:
            d = dict(r)
            d["question_title"] = d["question_title"] or f"题目 #{d['question_id']}"
            d["knowledge_point"] = d["knowledge_point"] or "顺序表"
            d["difficulty"] = int(d["difficulty"] or 3)
            d["zero_duration_anomaly"] = (d["duration_s"] or 0) == 0
            items.append(d)

        return {
            "items": items,
            "total": total,
            "page": page,
            "page_size": page_size,
            "total_pages": max(1, (total + page_size - 1) // page_size),
        }


@app.get("/api/sessions/{sid}/versions")
def get_session_versions(sid: int):
    """Return full code_version timeline for Process Replay & Diff Drawer (v1.1)."""
    with db_session() as conn:
        row = conn.execute(
            """
            SELECT s.*, q.title AS question_title, q.knowledge_point, q.difficulty, q.time_limit_min
            FROM session s
            LEFT JOIN question q ON q.id = s.question_id
            WHERE s.id = ?
            """,
            (sid,),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="作答记录不存在")
        cvs = conn.execute(
            "SELECT * FROM code_version WHERE session_id = ? ORDER BY seq ASC, id ASC",
            (sid,),
        ).fetchall()
        versions = []
        for cv in cvs:
            d = dict(cv)
            try:
                d["error_types"] = json.loads(d["error_types"] or "[]")
            except Exception:
                d["error_types"] = []
            versions.append(d)

        sess = dict(row)
        sess["question_title"] = sess["question_title"] or f"题目 #{sess['question_id']}"
        sess["knowledge_point"] = sess["knowledge_point"] or "顺序表"
        sess["difficulty"] = int(sess["difficulty"] or 3)
        return {"session": sess, "versions": versions}


@app.put("/api/sessions/{sid}")
def update_session(sid: int, payload: SessionUpdateRequest):
    with db_session() as conn:
        row = conn.execute("SELECT * FROM session WHERE id = ?", (sid,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="记录不存在")
        duration_s = payload.duration_s if payload.duration_s is not None else row["duration_s"]
        best_pass_rate = (
            clamp(payload.best_pass_rate, 0.0, 1.0)
            if payload.best_pass_rate is not None
            else row["best_pass_rate"]
        )
        submit_count = payload.submit_count if payload.submit_count is not None else row["submit_count"]
        consulted = payload.consulted if payload.consulted is not None else row["consulted"]
        total_errors = payload.total_errors if payload.total_errors is not None else row["total_errors"]

        conn.execute(
            """
            UPDATE session
            SET duration_s=?, best_pass_rate=?, submit_count=?, consulted=?, total_errors=?
            WHERE id=?
            """,
            (duration_s, best_pass_rate, submit_count, consulted, total_errors, sid),
        )
        return {"id": sid, "status": "updated"}


@app.delete("/api/sessions/{sid}")
def delete_session(sid: int):
    with db_session() as conn:
        exists = conn.execute("SELECT id FROM session WHERE id = ?", (sid,)).fetchone()
        if not exists:
            raise HTTPException(status_code=404, detail="记录不存在")
        conn.execute("DELETE FROM session WHERE id = ?", (sid,))
        return {"status": "deleted"}


@app.get("/api/sessions/export")
def export_sessions_json(course_id: str = DEFAULT_COURSE_ID):
    """Export sessions in §6.2 JSON schema for the active course."""
    with db_session() as conn:
        sessions = load_enriched_sessions(conn, course_id=course_id)
    out_sessions = []
    for s in sessions:
        err_types = []
        for cv in s["code_versions"]:
            err_types.extend(cv.get("error_types_list") or [])
        out_sessions.append(
            {
                "question_title": s["question_title"],
                "knowledge_point": s["knowledge_point"],
                "difficulty": s["difficulty"],
                "start_ts": s["start_ts"],
                "duration_s": s["duration_s"],
                "submit_count": s["submit_count"],
                "consulted": s["consulted"],
                "best_pass_rate": round(s["best_pass_rate"], 4),
                "error_types": err_types,
            }
        )
    return JSONResponse(
        content={
            "version": 1,
            "course_id": course_id,
            "exported_at": now_iso(),
            "sessions": out_sessions,
        }
    )


@app.post("/api/sessions/import")
def import_sessions_json(payload: Dict[str, Any], course_id: str = DEFAULT_COURSE_ID):
    """Atomic all-or-nothing JSON import (§6.2 + v1.2 multi-course)."""
    if not isinstance(payload, dict) or "sessions" not in payload or not isinstance(payload["sessions"], list):
        raise HTTPException(status_code=400, detail="JSON 结构无效：缺少 sessions 数组")

    raw_list = payload["sessions"]
    if len(raw_list) == 0:
        raise HTTPException(status_code=400, detail="sessions 数组为空，无可导入记录")

    required_fields = [
        "question_title",
        "knowledge_point",
        "difficulty",
        "start_ts",
        "duration_s",
        "submit_count",
        "best_pass_rate",
    ]

    with db_session() as conn:
        target_cid = payload.get("course_id") or course_id or DEFAULT_COURSE_ID
        if target_cid == ALL_COURSES_ID:
            target_cid = DEFAULT_COURSE_ID
        ctx = get_course_context(conn, target_cid)
        all_kps_across_courses = set(ctx["knowledge_points"])
        for c in list_courses(conn):
            all_kps_across_courses.update(c["knowledge_points"])

        validated: List[Dict[str, Any]] = []
        for idx, item in enumerate(raw_list, start=1):
            if not isinstance(item, dict):
                raise HTTPException(status_code=400, detail=f"第 {idx} 条记录不是有效对象")
            for f in required_fields:
                if f not in item or item[f] is None or item[f] == "":
                    raise HTTPException(status_code=400, detail=f"第 {idx} 条记录缺少必填字段：{f}")
            kp = str(item["knowledge_point"])
            if kp not in all_kps_across_courses:
                raise HTTPException(
                    status_code=400,
                    detail=f"第 {idx} 条记录知识点「{kp}」不在当前课程知识点列表内",
                )
            try:
                diff = int(item["difficulty"])
                if not (1 <= diff <= 5):
                    raise ValueError()
            except Exception:
                raise HTTPException(status_code=400, detail=f"第 {idx} 条记录 difficulty 须为 1–5 整数")
            try:
                dur_s = int(item["duration_s"])
                if dur_s < 0:
                    raise ValueError()
            except Exception:
                raise HTTPException(status_code=400, detail=f"第 {idx} 条记录 duration_s 须为非负整数")
            try:
                sub_cnt = int(item["submit_count"])
                if sub_cnt < 0:
                    raise ValueError()
            except Exception:
                raise HTTPException(status_code=400, detail=f"第 {idx} 条记录 submit_count 须为非负整数")
            try:
                bpr = float(item["best_pass_rate"])
            except Exception:
                raise HTTPException(status_code=400, detail=f"第 {idx} 条记录 best_pass_rate 须为数值")

            start_ts = str(item["start_ts"])
            try:
                start_dt = datetime.fromisoformat(start_ts.replace("Z", "+08:00"))
            except Exception:
                raise HTTPException(status_code=400, detail=f"第 {idx} 条记录 start_ts 时间格式无效")

            consulted = 1 if int(item.get("consulted", 0)) else 0
            error_types = item.get("error_types") or []
            if not isinstance(error_types, list):
                raise HTTPException(status_code=400, detail=f"第 {idx} 条记录 error_types 须为数组")

            validated.append(
                {
                    "question_title": str(item["question_title"]).strip(),
                    "knowledge_point": kp,
                    "difficulty": diff,
                    "start_ts": start_ts,
                    "end_ts": (start_dt + timedelta(seconds=dur_s)).isoformat(timespec="seconds"),
                    "duration_s": dur_s,
                    "submit_count": sub_cnt,
                    "consulted": consulted,
                    "best_pass_rate": clamp(round(bpr, 4), 0.0, 1.0),
                    "error_types": [str(e) for e in error_types],
                }
            )

        for rec in validated:
            q = conn.execute(
                "SELECT id FROM question WHERE title = ? LIMIT 1",
                (rec["question_title"],),
            ).fetchone()
            if q:
                qid = q["id"]
            else:
                cur_q = conn.execute(
                    """
                    INSERT INTO question(title, statement, knowledge_point, difficulty, reference_code, time_limit_min, source_note, course_id)
                    VALUES (?, '', ?, ?, '', 30, '导入题·待完善', ?)
                    """,
                    (rec["question_title"], rec["knowledge_point"], rec["difficulty"], ctx["id"]),
                )
                qid = cur_q.lastrowid

            cur_s = conn.execute(
                """
                INSERT INTO session(
                  question_id, start_ts, end_ts, duration_s, submit_count,
                  consulted, best_pass_rate, total_errors, abandoned, is_sample
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0)
                """,
                (
                    qid,
                    rec["start_ts"],
                    rec["end_ts"],
                    rec["duration_s"],
                    rec["submit_count"],
                    rec["consulted"],
                    rec["best_pass_rate"],
                    len(rec["error_types"]),
                ),
            )
            sid = cur_s.lastrowid

            if rec["error_types"] or rec["submit_count"] > 0:
                conn.execute(
                    """
                    INSERT INTO code_version(
                      session_id, seq, ts, content, lines, comment_lines,
                      compile_ok, error_count, error_types, pass_cases, total_cases, gap_s
                    ) VALUES (?, 1, ?, '', 0, 0, ?, ?, ?, ?, 5, ?)
                    """,
                    (
                        sid,
                        rec["end_ts"],
                        1 if rec["best_pass_rate"] > 0 else 0,
                        len(rec["error_types"]),
                        json.dumps(rec["error_types"], ensure_ascii=False),
                        int(round(rec["best_pass_rate"] * 5)),
                        rec["duration_s"],
                    ),
                )

        sessions = load_enriched_sessions(conn, course_id=ctx["id"])
        ensure_weekly_snapshot(conn, sessions, course_id=ctx["id"])
        evaluate_rules(conn, sessions, persist=True, course_ctx=ctx)

    return {"imported": len(validated), "status": "ok"}


# ---------- Analytics Views (P1, P4, P5, P8, M6, P6) ----------

@app.get("/api/dashboard")
def get_dashboard(course_id: str = DEFAULT_COURSE_ID):
    with db_session() as conn:
        ctx = get_course_context(conn, course_id)
        sessions = load_enriched_sessions(conn, course_id=ctx["id"])
        ensure_weekly_snapshot(conn, sessions, course_id=ctx["id"])
        radar = compute_radar(sessions)
        io_data = compute_io_analysis(sessions)
        trajectory = compute_trajectory(sessions, "6w", include_radar=False)
        rules = evaluate_rules(
            conn, sessions, io_data=io_data, trajectory_data=trajectory, persist=False, course_ctx=ctx
        )
        all_kp = compute_all_kp_mastery(conn, sessions, course_ctx=ctx)
        weak_kps = sorted(all_kp, key=lambda x: x["sort_key"], reverse=True)[:3]
        error_matrix = compute_error_matrix(sessions, course_ctx=ctx)
        kp_graph = compute_kp_prerequisite_graph(conn, sessions, course_ctx=ctx, precomputed_mastery=all_kp)
        snapshots = list_snapshots(conn, course_id=ctx["id"])

    baseline = None
    if snapshots:
        target_dt = datetime.now(TZ_CN) - timedelta(weeks=6)
        baseline = min(
            snapshots,
            key=lambda sn: abs(
                (datetime.strptime(sn["period_start"], "%Y-%m-%d").replace(tzinfo=TZ_CN) - target_dt).total_seconds()
            ),
        )

    now_dt = datetime.now(TZ_CN)
    week_start = (now_dt - timedelta(days=now_dt.weekday())).replace(hour=0, minute=0, second=0, microsecond=0)
    this_week = [s for s in sessions if s["dt"] and s["dt"] >= week_start]
    prev_week = [
        s for s in sessions
        if s["dt"] and (week_start - timedelta(days=7)) <= s["dt"] < week_start
    ]
    if not this_week and sessions:
        latest_dt = max(s["dt"] for s in sessions if s["dt"])
        this_week = [s for s in sessions if s["dt"] and s["dt"] >= latest_dt - timedelta(days=7)]
        prev_week = [
            s for s in sessions
            if s["dt"] and (latest_dt - timedelta(days=14)) <= s["dt"] < (latest_dt - timedelta(days=7))
        ]

    wk_count = len(this_week)
    wk_valid_dur = [s["duration_s"] / 60.0 for s in this_week if s["duration_s"] > 0]
    wk_avg_min = round(sum(wk_valid_dur) / len(wk_valid_dur), 1) if wk_valid_dur else None
    wk_avg_pass = (
        round(sum(s["best_pass_rate"] for s in this_week) / wk_count, 3) if wk_count > 0 else None
    )

    prev_count = len(prev_week)
    prev_dur = [s["duration_s"] / 60.0 for s in prev_week if s["duration_s"] > 0]
    prev_avg_min = (sum(prev_dur) / len(prev_dur)) if prev_dur else None
    prev_avg_pass = (
        (sum(s["best_pass_rate"] for s in prev_week) / prev_count) if prev_count > 0 else None
    )

    delta_count = (wk_count - prev_count) if (sessions and prev_count > 0) else None
    delta_avg_min = (
        round(wk_avg_min - prev_avg_min, 1)
        if (wk_avg_min is not None and prev_avg_min is not None)
        else None
    )
    delta_avg_pass = (
        round((wk_avg_pass - prev_avg_pass) * 100.0, 1)
        if (wk_avg_pass is not None and prev_avg_pass is not None)
        else None
    )

    sample_cnt = sum(1 for s in sessions if s["is_sample"] == 1)
    real_cnt = sum(1 for s in sessions if s["is_sample"] == 0)

    return {
        "course": ctx,
        "radar": radar,
        "baseline_snapshot": baseline,
        "kpis": {
            "week_count": wk_count if sessions else None,
            "week_avg_min": wk_avg_min,
            "week_avg_pass": wk_avg_pass,
            "delta_count": delta_count,
            "delta_avg_min": delta_avg_min,
            "delta_avg_pass": delta_avg_pass,
        },
        "today_advice": rules[0] if rules else None,
        "rules": rules,
        "rules_count": len(rules),
        "mini_trend": trajectory["weeks"],
        "weak_kps": weak_kps,
        "error_matrix": error_matrix,
        "kp_graph": kp_graph,
        "show_sample_badge": sample_cnt > 0 and real_cnt == 0,
        "total_sessions": len(sessions),
    }


@app.get("/api/error-matrix")
def get_error_matrix(course_id: str = DEFAULT_COURSE_ID):
    with db_session() as conn:
        ctx = get_course_context(conn, course_id)
        sessions = load_enriched_sessions(conn, course_id=ctx["id"])
    return compute_error_matrix(sessions, course_ctx=ctx)


@app.get("/api/kp-graph")
def get_kp_graph(course_id: str = DEFAULT_COURSE_ID):
    with db_session() as conn:
        ctx = get_course_context(conn, course_id)
        sessions = load_enriched_sessions(conn, course_id=ctx["id"])
        return compute_kp_prerequisite_graph(conn, sessions, course_ctx=ctx)


@app.get("/api/io-analysis")
def get_io_analysis(course_id: str = DEFAULT_COURSE_ID, kps: Optional[str] = None):
    selected = [k for k in kps.split(",") if k] if kps else None
    with db_session() as conn:
        ctx = get_course_context(conn, course_id)
        sessions = load_enriched_sessions(conn, course_id=ctx["id"])
        io_data = compute_io_analysis(sessions, selected_kps=selected)
        full_io = io_data if not selected else compute_io_analysis(sessions)
        rules = evaluate_rules(conn, sessions, io_data=full_io, persist=False, course_ctx=ctx)
        all_kp = compute_all_kp_mastery(conn, sessions, course_ctx=ctx)
        io_data["blackholes"] = attach_blackhole_attributions(io_data["blackholes"], rules, all_kp)
    return io_data


@app.get("/api/teacher/sample-class")
def get_teacher_sample_class(course_id: str = DEFAULT_COURSE_ID):
    with db_session() as conn:
        ctx = get_course_context(conn, course_id)
    return generate_sample_class_bundles(course_ctx=ctx)


@app.post("/api/teacher/aggregate")
def post_teacher_aggregate(payload: Dict[str, Any], course_id: str = DEFAULT_COURSE_ID):
    bundles = payload.get("bundles")
    if not isinstance(bundles, list) or len(bundles) == 0:
        raise HTTPException(status_code=400, detail="请至少上传 1 份有效的学生导出 JSON 文件")
    if len(bundles) > 100:
        raise HTTPException(status_code=400, detail="单次最多汇总 100 份学生记录")
    with db_session() as conn:
        ctx = get_course_context(conn, course_id)
    try:
        return aggregate_class_bundles(bundles, is_sample=False, course_ctx=ctx)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.get("/api/trajectory")
def get_trajectory(
    course_id: str = DEFAULT_COURSE_ID,
    range_filter: str = Query("6w", pattern="^(2w|6w|all)$"),
):
    with db_session() as conn:
        ctx = get_course_context(conn, course_id)
        sessions = load_enriched_sessions(conn, course_id=ctx["id"])
        ensure_weekly_snapshot(conn, sessions, course_id=ctx["id"])
        traj = compute_trajectory(sessions, range_filter)
        snaps = list_snapshots(conn, course_id=ctx["id"])
        current_radar = compute_radar(sessions)
    return {
        "trajectory": traj,
        "snapshots": snaps,
        "current_radar": current_radar,
    }


@app.post("/api/snapshots")
def manual_snapshot(course_id: str = DEFAULT_COURSE_ID):
    with db_session() as conn:
        ctx = get_course_context(conn, course_id)
        sessions = load_enriched_sessions(conn, course_id=ctx["id"])
        snap = create_snapshot(conn, sessions, course_id=ctx["id"])
    return snap


@app.get("/api/diagnosis")
def get_diagnosis(course_id: str = DEFAULT_COURSE_ID):
    with db_session() as conn:
        ctx = get_course_context(conn, course_id)
        sessions = load_enriched_sessions(conn, course_id=ctx["id"])
        rules = evaluate_rules(conn, sessions, persist=True, course_ctx=ctx)
        weak_kps = compute_weak_knowledge_points(conn, sessions, course_ctx=ctx)
    return {
        "rules": rules,
        "weak_kps": weak_kps,
        "total_sessions": len(sessions),
    }


@app.get("/api/report")
def get_report(course_id: str = DEFAULT_COURSE_ID):
    with db_session() as conn:
        return assemble_report(conn, course_id=course_id)


# ---------- Sample Data & Maintenance ----------

@app.post("/api/sample/load")
def api_load_sample(course_id: str = DEFAULT_COURSE_ID):
    with db_session() as conn:
        ctx = get_course_context(conn, course_id)
        info = load_sample_data(conn, course_id=ctx["id"])
        sessions = load_enriched_sessions(conn, course_id=ctx["id"])
        evaluate_rules(conn, sessions, persist=True, course_ctx=ctx)
    return {"status": "ok", "course_id": ctx["id"], "course_name": ctx["name"], **info}


@app.post("/api/sample/clear")
def api_clear_sample(course_id: str = DEFAULT_COURSE_ID):
    with db_session() as conn:
        if course_id == ALL_COURSES_ID:
            cur = conn.execute("DELETE FROM session WHERE is_sample = 1")
            real_cnt = conn.execute("SELECT COUNT(*) FROM session WHERE is_sample = 0").fetchone()[0]
            if real_cnt == 0:
                conn.execute("DELETE FROM snapshot")
                conn.execute("DELETE FROM rule_hit")
        else:
            cur = conn.execute(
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
                conn.execute("DELETE FROM snapshot WHERE COALESCE(course_id, 'data_structures') = ?", (course_id,))
    return {"status": "ok", "deleted": cur.rowcount}


@app.post("/api/data/clear-all")
def api_clear_all():
    if PUBLIC_DEMO_MODE or CLOUD_MODE:
        raise HTTPException(status_code=403, detail="公开/云端模式下已禁用清空全库操作")
    with db_session() as conn:
        conn.execute("DELETE FROM session")
        conn.execute("DELETE FROM snapshot")
        conn.execute("DELETE FROM rule_hit")
    return {"status": "ok"}
