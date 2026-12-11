"""SQLite database initialization, migration, and multi-course seeding (§6.1 + v1.2)."""
import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Iterator, Optional

from app.config import (
    DATA_DIR,
    DB_PATH,
    DEFAULT_COURSE_ID,
    KP_PREREQUISITES,
    PALETTE,
    POINTER_KNOWLEDGE_POINTS,
    SEED_EXTRA_COURSES_PATH,
    SEED_QUESTIONS_PATH,
    SUPPORTED_KNOWLEDGE_POINTS,
)
from app.courses import assign_kp_colors

TZ_CN = timezone(timedelta(hours=8))

SCHEMA_SQL = """
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS course(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  knowledge_points_json TEXT NOT NULL,
  prerequisites_json TEXT NOT NULL,
  pointer_kps_json TEXT NOT NULL,
  kp_colors_json TEXT NOT NULL,
  is_builtin INTEGER DEFAULT 1,
  created_ts TEXT
);

CREATE TABLE IF NOT EXISTS question(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  statement TEXT,
  knowledge_point TEXT NOT NULL,
  difficulty INTEGER CHECK(difficulty BETWEEN 1 AND 5),
  reference_code TEXT,
  time_limit_min INTEGER DEFAULT 30,
  source_note TEXT,
  course_id TEXT DEFAULT 'data_structures'
);

CREATE TABLE IF NOT EXISTS testcase(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question_id INTEGER NOT NULL,
  seq INTEGER,
  input TEXT,
  expected TEXT,
  FOREIGN KEY(question_id) REFERENCES question(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS session(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question_id INTEGER,
  start_ts TEXT,
  end_ts TEXT,
  duration_s INTEGER,
  submit_count INTEGER DEFAULT 0,
  consulted INTEGER DEFAULT 0,
  best_pass_rate REAL,
  total_errors INTEGER DEFAULT 0,
  abandoned INTEGER DEFAULT 0,
  is_sample INTEGER DEFAULT 0,
  FOREIGN KEY(question_id) REFERENCES question(id)
);

CREATE TABLE IF NOT EXISTS code_version(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  seq INTEGER,
  ts TEXT,
  content TEXT,
  lines INTEGER,
  comment_lines INTEGER,
  compile_ok INTEGER,
  error_count INTEGER,
  error_types TEXT,
  pass_cases INTEGER,
  total_cases INTEGER,
  gap_s INTEGER,
  FOREIGN KEY(session_id) REFERENCES session(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS snapshot(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  period_start TEXT,
  period_end TEXT,
  radar_json TEXT,
  metrics_json TEXT,
  created_ts TEXT,
  course_id TEXT DEFAULT 'data_structures'
);

CREATE TABLE IF NOT EXISTS rule_hit(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER,
  rule_id TEXT,
  value REAL,
  evidence_json TEXT,
  created_ts TEXT
);

CREATE INDEX IF NOT EXISTS idx_session_start ON session(start_ts);
CREATE INDEX IF NOT EXISTS idx_cv_session ON code_version(session_id);
"""


def get_connection(db_path: Optional[Path] = None) -> sqlite3.Connection:
    path = Path(db_path) if db_path is not None else DB_PATH
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), timeout=15.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.execute("PRAGMA synchronous = NORMAL;")
    return conn


@contextmanager
def db_session(db_path: Optional[Path] = None) -> Iterator[sqlite3.Connection]:
    conn = get_connection(db_path)
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def _ensure_column(conn: sqlite3.Connection, table: str, column: str, definition: str) -> None:
    cols = {r["name"] for r in conn.execute(f"PRAGMA table_info({table})").fetchall()}
    if column not in cols:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")


def init_db(db_path: Optional[Path] = None, seed_path: Optional[Path] = None) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with db_session(db_path) as conn:
        conn.executescript(SCHEMA_SQL)
        # Non-destructive migrations for databases created in v1.0 / v1.1
        _ensure_column(conn, "question", "course_id", "TEXT DEFAULT 'data_structures'")
        _ensure_column(conn, "snapshot", "course_id", "TEXT DEFAULT 'data_structures'")
        conn.execute("UPDATE question SET course_id = 'data_structures' WHERE course_id IS NULL OR course_id = ''")
        conn.execute("UPDATE snapshot SET course_id = 'data_structures' WHERE course_id IS NULL OR course_id = ''")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_question_course ON question(course_id)")

        _seed_builtin_courses(conn, seed_path or SEED_QUESTIONS_PATH, SEED_EXTRA_COURSES_PATH)


def _insert_questions(conn: sqlite3.Connection, questions: list, course_id: str) -> None:
    for q in questions:
        cur = conn.execute(
            """
            INSERT INTO question(title, statement, knowledge_point, difficulty, reference_code, time_limit_min, source_note, course_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                q["title"],
                q.get("statement", ""),
                q["knowledge_point"],
                int(q.get("difficulty", 2)),
                q.get("reference_code", ""),
                int(q.get("time_limit_min", 30)),
                q.get("source_note", "教材习题改编"),
                course_id,
            ),
        )
        qid = cur.lastrowid
        for idx, tc in enumerate(q.get("testcases", []), start=1):
            conn.execute(
                "INSERT INTO testcase(question_id, seq, input, expected) VALUES (?, ?, ?, ?)",
                (qid, idx, tc.get("input", ""), tc.get("expected", "")),
            )


def _seed_builtin_courses(
    conn: sqlite3.Connection,
    ds_seed_path: Path,
    extra_courses_path: Path,
) -> None:
    now_str = datetime.now(TZ_CN).isoformat(timespec="seconds")

    # 1. Built-in Course 1: 数据结构 (40 questions)
    if not conn.execute("SELECT 1 FROM course WHERE id = ?", (DEFAULT_COURSE_ID,)).fetchone():
        conn.execute(
            """
            INSERT INTO course(id, name, description, knowledge_points_json, prerequisites_json, pointer_kps_json, kp_colors_json, is_builtin, created_ts)
            VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
            """,
            (
                DEFAULT_COURSE_ID,
                "数据结构",
                "软件学院《数据结构》核心课程（C11 线性表、栈队列、串、树、图、查找、排序）",
                json.dumps(SUPPORTED_KNOWLEDGE_POINTS, ensure_ascii=False),
                json.dumps(KP_PREREQUISITES, ensure_ascii=False),
                json.dumps(sorted(POINTER_KNOWLEDGE_POINTS), ensure_ascii=False),
                json.dumps(PALETTE["kp_colors"], ensure_ascii=False),
                now_str,
            ),
        )
    ds_cnt = conn.execute(
        "SELECT COUNT(*) FROM question WHERE COALESCE(course_id, 'data_structures') = ?",
        (DEFAULT_COURSE_ID,),
    ).fetchone()[0]
    if ds_cnt == 0 and ds_seed_path.exists():
        _insert_questions(conn, json.loads(ds_seed_path.read_text(encoding="utf-8")), DEFAULT_COURSE_ID)

    # 2. Built-in Extra Courses: C语言程序设计基础 & 算法设计与分析
    if extra_courses_path.exists():
        extra_courses = json.loads(extra_courses_path.read_text(encoding="utf-8"))
        for c in extra_courses:
            cid = c["id"]
            if not conn.execute("SELECT 1 FROM course WHERE id = ?", (cid,)).fetchone():
                kps = c["knowledge_points"]
                conn.execute(
                    """
                    INSERT INTO course(id, name, description, knowledge_points_json, prerequisites_json, pointer_kps_json, kp_colors_json, is_builtin, created_ts)
                    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
                    """,
                    (
                        cid,
                        c["name"],
                        c.get("description", ""),
                        json.dumps(kps, ensure_ascii=False),
                        json.dumps(c.get("prerequisites", {}), ensure_ascii=False),
                        json.dumps(c.get("pointer_kps", []), ensure_ascii=False),
                        json.dumps(assign_kp_colors(kps), ensure_ascii=False),
                        now_str,
                    ),
                )
            c_cnt = conn.execute(
                "SELECT COUNT(*) FROM question WHERE course_id = ?", (cid,)
            ).fetchone()[0]
            if c_cnt == 0 and c.get("questions"):
                _insert_questions(conn, c["questions"], cid)
