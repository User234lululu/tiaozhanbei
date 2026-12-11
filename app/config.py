"""Centralized configuration and constants for CodeTrail (§8)."""
import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
APP_DIR = BASE_DIR / "app"
STATIC_DIR = BASE_DIR / "static"
DATA_DIR = BASE_DIR / "data"
SEED_DIR = BASE_DIR / "seed"
DB_PATH = DATA_DIR / "codetrail.db"
SEED_QUESTIONS_PATH = SEED_DIR / "questions.json"
SEED_EXTRA_COURSES_PATH = SEED_DIR / "courses_extra.json"
DEFAULT_COURSE_ID = "data_structures"
ALL_COURSES_ID = "all"

# Low-saturation palette pool for arbitrary custom courses
KP_COLOR_POOL = [
    "#3B4C60",
    "#5A6E85",
    "#7A8FA5",
    "#94A9BC",
    "#6F8B7A",
    "#8C9E6F",
    "#A5766B",
    "#8A7A96",
    "#5D737E",
    "#7D8E68",
    "#9A7568",
    "#7A6F8E",
]

# Safety switches:
# PUBLIC_DEMO_MODE=1: for sharing a personal laptop via tunnel (disables gcc execution completely)
# CLOUD_MODE=1: for dedicated Linux cloud server (enables sandboxed gcc with rlimits + syscall guard, blocks destructive deletes)
PUBLIC_DEMO_MODE = os.environ.get("CODETRAIL_PUBLIC_DEMO", "0").strip() in ("1", "true", "True", "yes")
CLOUD_MODE = os.environ.get("CODETRAIL_CLOUD_MODE", "0").strip() in ("1", "true", "True", "yes")

# §8.1 Algorithm thresholds
PIT_MIN_SESSIONS = 5
QUADRANT_THRESHOLD = "median"
MARGINAL_THRESHOLD = 0.02
PIT_MIN_SAMPLES_KP = 5  # Adjusted from 8 to 5 so 40 sample records (5/KP) demonstrate inflection points
BLACKHOLE_TIME_RATIO = 2.0
BLACKHOLE_PASS_MAX = 0.5
COMPILE_TIMEOUT_S = 10
CASE_TIMEOUT_S = 3
SAMPLE_SEED = 20261211
SAMPLE_COUNT = 40

SUPPORTED_KNOWLEDGE_POINTS = [
    "顺序表",
    "链表",
    "栈与队列",
    "串",
    "树",
    "图",
    "查找",
    "排序",
]

POINTER_KNOWLEDGE_POINTS = {"链表", "树", "图"}

# 《数据结构》课程知识点前置依赖关系（规则图谱，白盒可解释）
KP_PREREQUISITES = {
    "顺序表": [],
    "链表": ["顺序表"],
    "栈与队列": ["顺序表", "链表"],
    "串": ["顺序表"],
    "树": ["链表", "栈与队列"],
    "图": ["链表", "栈与队列", "树"],
    "查找": ["顺序表", "树"],
    "排序": ["顺序表", "树"],
}

PREREQ_MASTERY_THRESHOLD = 0.60

# §8.2 Diagnostic rule thresholds & severity ordering
RULE_THRESHOLDS = {
    "R1": 0.5,              # syntax error ratio > 0.5
    "R2": 0.3,              # type mismatch ratio > 0.3
    "R2_POINTER_SHARE": 0.5,  # >= 50% of type mismatch errors in pointer KPs
    "R3": 4.0,              # average submit count of passed sessions > 4
    "R4": 0.4,              # stuck quadrant ratio > 0.4
    "R5": 0.3,              # perfunctory quadrant ratio > 0.3
    "R6": 0.05,             # comment ratio < 0.05
    "R7": 60.0,             # average function length > 60
    "R8": 3,                # 3 consecutive weeks with negative slope
    "R9": 0.35,             # pass-rate std within a KP > 0.35
    "R10": 0,               # KP with questions but 0 sessions
}

RULE_SEVERITY_ORDER = ["R4", "R1", "R2", "R3", "R8", "R9", "R5", "R6", "R7", "R10"]

# §4.2.1 Eight error labels (priority order)
ERROR_LABELS = [
    "语法错误",
    "类型不匹配",
    "未声明标识符",
    "指针与内存",
    "数组与越界",
    "头文件与链接",
    "逻辑错误",
    "运行期错误",
]

# §4.3.2 Radar axes (fixed order)
RADAR_AXES = [
    "编译能力",
    "调试能力",
    "算法实现",
    "代码规范",
    "稳定性",
    "学习速度",
]

# §8.3 Palette (monochromatic + restrained accents)
PALETTE = {
    "primary": "#2F3B4A",
    "secondary": "#6B7B8C",
    "grid": "#A8B4C0",
    "border": "#E3E7EC",
    "divider": "#D6DCE3",
    "danger": "#B4232A",
    "sample_badge": "#C77700",
    "success": "#2E7D4F",
    "kp_colors": {
        "顺序表": "#3B4C60",
        "链表": "#5A6E85",
        "栈与队列": "#7A8FA5",
        "串": "#94A9BC",
        "树": "#6F8B7A",
        "图": "#8C9E6F",
        "查找": "#A5766B",
        "排序": "#8A7A96",
    },
}
