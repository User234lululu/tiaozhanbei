"""Lightweight regex-based C static analysis & gcc error label mapping (§4.2)."""
from functools import lru_cache
import re
from typing import Dict, List, Tuple

# §4.2.1 Eight error labels in priority order
_ERROR_PATTERNS: List[Tuple[str, List[str]]] = [
    (
        "语法错误",
        [
            "expected ';'",
            "expected ',' or ';'",
            "expected expression",
            "expected ')'",
            "expected '}'",
            "expected ']'",
            "expected '('",
            "expected '{'",
            "expected declaration",
            "expected identifier",
            "expected statement",
            "expected '='",
            "missing terminating",
            "stray '",
            "syntax error",
        ],
    ),
    (
        "类型不匹配",
        [
            "incompatible type",
            "incompatible pointer type",
            "int-conversion",
            "pointer from integer",
            "makes pointer from integer",
            "makes integer from pointer",
            "invalid operands to binary",
            "passing argument",
            "assignment to",
            "from incompatible",
        ],
    ),
    (
        "未声明标识符",
        [
            "undeclared",
            "implicit declaration of function",
            "unknown type name",
            "has no member named",
        ],
    ),
    (
        "指针与内存",
        [
            "dereferencing pointer to incomplete type",
            "invalid use of void expression",
            "invalid type argument of unary '*'",
            "segmentation fault",
            "null pointer",
        ],
    ),
    (
        "数组与越界",
        [
            "subscripted value is neither array nor pointer",
            "array subscript",
            "array-bounds",
            "stringop-overflow",
            "size of array",
        ],
    ),
    (
        "头文件与链接",
        [
            "no such file or directory",
            "undefined reference to",
            "multiple definition of",
            "ld returned",
        ],
    ),
]

_C_KEYWORDS = {
    "if", "for", "while", "switch", "return", "else", "do", "case", "default",
    "sizeof", "typedef", "struct", "union", "enum", "break", "continue", "goto",
}

_SINGLE_LETTER_VAR_RE = re.compile(
    r"\b(?:int|char|float|double|long|short)\s+([a-zA-Z])\b"
)
_ALL_VAR_DECL_RE = re.compile(
    r"\b(?:int|char|float|double|long|short)\s+\*?\s*([a-zA-Z_][a-zA-Z0-9_]*)\b"
)
_CHINESE_ID_RE = re.compile(r"[\u4e00-\u9fff]+")
_FUNC_DEF_RE = re.compile(
    r"^\s*(?:static\s+|inline\s+)?(?:unsigned\s+|signed\s+|const\s+)?"
    r"(?:void|int|char|float|double|long|short|bool|size_t|struct\s+\w+|\w+_t)\s*\*?\s+"
    r"([a-zA-Z_]\w*)\s*\([^;]*\)\s*\{?",
    re.MULTILINE,
)
_COMPLEXITY_TOKEN_RE = re.compile(r"\b(?:if|for|while|case|switch)\b|&&|\|\|")
_INT_LITERAL_RE = re.compile(r"(?<![a-zA-Z0-9_.])(-?\d+)(?![a-zA-Z0-9_.])")


def map_error_label(message: str) -> str:
    """Map a single gcc diagnostic message to one of the 8 standard labels."""
    low = (message or "").lower()
    for label, keywords in _ERROR_PATTERNS:
        for kw in keywords:
            if kw in low:
                return label
    return "运行期错误"


def strip_comments_and_strings(code: str) -> str:
    """Remove C comments and string/char literals for lightweight analysis."""
    code = re.sub(r"/\*[\s\S]*?\*/", " ", code)
    code = re.sub(r"//[^\n]*", " ", code)
    code = re.sub(r'"(?:\\.|[^"\\])*"', '""', code)
    code = re.sub(r"'(?:\\.|[^'\\])*'", "''", code)
    return code


@lru_cache(maxsize=4096)
def _analyze_code_cached(code: str) -> Tuple[Tuple[str, float], ...]:
    """Cached implementation of lightweight regex/brace-counting static analysis."""
    text = (code or "").replace("\r\n", "\n")
    raw_lines = text.split("\n")

    effective_lines = 0
    comment_lines = 0
    in_block = False

    for line in raw_lines:
        stripped = line.strip()
        if not stripped:
            continue
        has_comment = False
        has_code = False

        idx = 0
        n = len(stripped)
        while idx < n:
            if in_block:
                has_comment = True
                end = stripped.find("*/", idx)
                if end == -1:
                    idx = n
                else:
                    in_block = False
                    idx = end + 2
            else:
                if stripped.startswith("//", idx):
                    has_comment = True
                    idx = n
                elif stripped.startswith("/*", idx):
                    has_comment = True
                    in_block = True
                    idx += 2
                else:
                    if not stripped[idx].isspace():
                        has_code = True
                    idx += 1

        if has_comment:
            comment_lines += 1
        if has_code:
            effective_lines += 1

    cleaned = strip_comments_and_strings(text)

    # Single-letter variables and total declared variables
    single_vars = _SINGLE_LETTER_VAR_RE.findall(cleaned)
    all_vars = [v for v in _ALL_VAR_DECL_RE.findall(cleaned) if v not in _C_KEYWORDS]
    single_var_count = len(single_vars)
    total_var_count = max(len(all_vars), single_var_count)

    # Chinese identifiers outside comments/strings
    chinese_names = len(_CHINESE_ID_RE.findall(cleaned))

    # Function count & rough cyclomatic complexity per function
    func_matches = [
        m for m in _FUNC_DEF_RE.finditer(cleaned) if m.group(1) not in _C_KEYWORDS
    ]
    func_count = len(func_matches)

    comment_ratio = (comment_lines / effective_lines) if effective_lines > 0 else 0.0
    naming_ratio = (
        1.0 - (single_var_count / total_var_count) if total_var_count > 0 else 1.0
    )
    avg_func_len = (
        effective_lines / func_count if func_count > 0 else float(effective_lines)
    )

    # Approximate cyclomatic complexity per function using brace matching
    cc_values: List[int] = []
    for m in func_matches:
        brace_start = cleaned.find("{", m.start())
        if brace_start == -1:
            continue
        depth = 0
        pos = brace_start
        body_end = len(cleaned)
        while pos < len(cleaned):
            ch = cleaned[pos]
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    body_end = pos + 1
                    break
            pos += 1
        body = cleaned[brace_start:body_end]
        tokens = _COMPLEXITY_TOKEN_RE.findall(body)
        cc_values.append(1 + len(tokens))

    if cc_values:
        avg_cc = sum(cc_values) / len(cc_values)
    else:
        avg_cc = 1.0 + len(_COMPLEXITY_TOKEN_RE.findall(cleaned))

    # Magic numbers (exclude 0, 1, -1; ignore #include / #define header lines)
    code_no_preproc = "\n".join(
        ln for ln in cleaned.split("\n") if not ln.lstrip().startswith("#")
    )
    magic_numbers = 0
    for m in _INT_LITERAL_RE.finditer(code_no_preproc):
        try:
            val = int(m.group(1))
        except ValueError:
            continue
        if val not in (-1, 0, 1):
            magic_numbers += 1

    return (
        ("lines", effective_lines),
        ("comment_lines", comment_lines),
        ("comment_ratio", round(comment_ratio, 4)),
        ("single_var_count", single_var_count),
        ("total_var_count", total_var_count),
        ("naming_ratio", round(max(0.0, min(1.0, naming_ratio)), 4)),
        ("chinese_names", chinese_names),
        ("func_count", func_count),
        ("avg_func_len", round(avg_func_len, 2)),
        ("avg_cc", round(avg_cc, 2)),
        ("magic_numbers", magic_numbers),
    )


def analyze_code(code: str) -> Dict[str, float]:
    """Perform lightweight regex/brace-counting static analysis on C source (§4.2.2)."""
    return dict(_analyze_code_cached(code or ""))
