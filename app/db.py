"""SQLite database initialization, connection management, and seeding (§6.1)."""
import json
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator, Optional

from app.config import DATA_DIR, DB_PATH, SEED_QUESTIONS_PATH

SCHEMA_SQL = """
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS question(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  statement TEXT,
  knowledge_point TEXT NOT NULL,
  difficulty INTEGER CHECK(difficulty BETWEEN 1 AND 5),
  reference_code TEXT,
  time_limit_min INTEGER DEFAULT 30,
  source_note TEXT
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
  created_ts TEXT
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


def init_db(db_path: Optional[Path] = None, seed_path: Optional[Path] = None) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with db_session(db_path) as conn:
        conn.executescript(SCHEMA_SQL)
        count = conn.execute("SELECT COUNT(*) FROM question").fetchone()[0]
        if count == 0:
            _seed_questions(conn, seed_path or SEED_QUESTIONS_PATH)


def _seed_questions(conn: sqlite3.Connection, seed_path: Path) -> None:
    if not seed_path.exists():
        return
    data = json.loads(seed_path.read_text(encoding="utf-8"))
    for q in data:
        cur = conn.execute(
            """
            INSERT INTO question(title, statement, knowledge_point, difficulty, reference_code, time_limit_min, source_note)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                q["title"],
                q.get("statement", ""),
                q["knowledge_point"],
                int(q.get("difficulty", 2)),
                q.get("reference_code", ""),
                int(q.get("time_limit_min", 30)),
                q.get("source_note", "教材习题改编"),
            ),
        )
        qid = cur.lastrowid
        for idx, tc in enumerate(q.get("testcases", []), start=1):
            conn.execute(
                """
                INSERT INTO testcase(question_id, seq, input, expected)
                VALUES (?, ?, ?, ?)
                """,
                (qid, idx, tc.get("input", ""), tc.get("expected", "")),
            )
